//! Spawn without a shell, cap the captured output, and enforce a timeout that kills the whole process tree
//! (port of `src/spawn.ts`). NO allowlist here: callers must validate the command first (see `exec.rs`).
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};

#[derive(Debug, Clone)]
pub struct RunOptions {
    pub cwd: PathBuf,
    pub timeout_ms: u64,
    pub max_output_bytes: usize,
    /// Keep the LAST `max_output_bytes` of each stream instead of the first.
    pub tail: bool,
}

impl RunOptions {
    pub fn new(cwd: impl Into<PathBuf>) -> Self {
        Self { cwd: cwd.into(), timeout_ms: 60_000, max_output_bytes: 1_000_000, tail: false }
    }
    pub fn timeout_ms(mut self, ms: u64) -> Self {
        self.timeout_ms = ms;
        self
    }
    pub fn max_output_bytes(mut self, n: usize) -> Self {
        self.max_output_bytes = n;
        self
    }
    pub fn tail(mut self, on: bool) -> Self {
        self.tail = on;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunResult {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub truncated: bool,
}

/// After a kill, how long to wait for the streams to close before giving up on them.
const SETTLE: Duration = Duration::from_secs(3);
/// After a normal exit, how long to wait for output still in flight when a leftover process holds the pipes.
const DRAIN: Duration = Duration::from_secs(2);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Kill the child and everything it started. Windows: `taskkill /T /F`; Unix: the child leads its own process group.
pub async fn kill_tree(child: &mut Child) {
    let Some(pid) = child.id() else { return };
    #[cfg(windows)]
    {
        // Fixed argv, never built from tool input.
        let ok = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            let _ = child.start_kill();
        }
    }
    #[cfg(unix)]
    {
        // SAFETY: plain syscall with a pid we own; a negative pid signals the whole process group.
        let r = unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
        if r != 0 {
            let _ = child.start_kill();
        }
    }
}

/// What has been read so far from one stream. Shared with the reader task so an aborted reader loses nothing.
#[derive(Default)]
struct Captured {
    buf: Vec<u8>,
    truncated: bool,
}

async fn capture<R: AsyncRead + Unpin>(mut r: R, max: usize, tail: bool, shared: Arc<Mutex<Captured>>) {
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let n = match r.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let mut c = shared.lock().unwrap_or_else(|e| e.into_inner());
        if tail {
            c.buf.extend_from_slice(&chunk[..n]);
            if c.buf.len() > max {
                c.truncated = true;
                // keep memory bounded: drop the front once we hold twice the cap
                if c.buf.len() > max * 2 {
                    let cut = c.buf.len() - max;
                    c.buf.drain(..cut);
                }
            }
        } else if c.buf.len() < max {
            let take = (max - c.buf.len()).min(n);
            c.buf.extend_from_slice(&chunk[..take]);
            if take < n {
                c.truncated = true;
            }
        } else {
            c.truncated = true;
        }
    }
}

/// Final text of a stream: apply the cap exactly, then cut on a UTF-8 character boundary so a split character never
/// turns into U+FFFD at the cut.
fn finish(shared: &Arc<Mutex<Captured>>, max: usize, tail: bool) -> (String, bool) {
    let mut c = shared.lock().unwrap_or_else(|e| e.into_inner());
    let mut truncated = c.truncated;
    if tail && c.buf.len() > max {
        let cut = c.buf.len() - max;
        c.buf.drain(..cut);
        truncated = true;
    }
    let mut bytes: &[u8] = &c.buf;
    if truncated {
        if tail {
            while let Some(&b) = bytes.first() {
                if b & 0xC0 == 0x80 {
                    bytes = &bytes[1..]; // continuation byte of a character whose start was cut off
                } else {
                    break;
                }
            }
        } else if let Err(e) = std::str::from_utf8(bytes) {
            if e.error_len().is_none() {
                bytes = &bytes[..e.valid_up_to()]; // incomplete character at the very end
            }
        }
    }
    (String::from_utf8_lossy(bytes).into_owned(), truncated)
}

/// Spawn `file argv...` (no shell). `env` entries are added to the inherited environment.
pub async fn spawn_bounded(file: &str, argv: &[String], opts: &RunOptions, env: &HashMap<String, String>) -> std::io::Result<RunResult> {
    let mut cmd = Command::new(file);
    cmd.args(argv)
        .current_dir(&opts.cwd)
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(unix)]
    cmd.process_group(0); // own process group so kill_tree can signal -pid

    let mut child = cmd.spawn()?;
    let out = child.stdout.take().expect("piped stdout");
    let err = child.stderr.take().expect("piped stderr");
    let (max, tail) = (opts.max_output_bytes, opts.tail);
    let (so, se) = (Arc::new(Mutex::new(Captured::default())), Arc::new(Mutex::new(Captured::default())));
    let mut out_task = tokio::spawn(capture(out, max, tail, so.clone()));
    let mut err_task = tokio::spawn(capture(err, max, tail, se.clone()));

    let wait = tokio::time::timeout(Duration::from_millis(opts.timeout_ms), child.wait()).await;
    let (code, timed_out) = match wait {
        Ok(status) => (status?.code(), false),
        Err(_) => {
            kill_tree(&mut child).await;
            let _ = tokio::time::timeout(SETTLE, child.wait()).await;
            (None, true)
        }
    };

    // Normally the pipes close when the process exits. If a leftover process still holds them, wait a bounded time for
    // BOTH streams together, then keep what was read: output is never thrown away.
    let grace = if timed_out { SETTLE } else { DRAIN };
    let _ = tokio::time::timeout(grace, async {
        let _ = tokio::join!(&mut out_task, &mut err_task);
    })
    .await;
    out_task.abort();
    err_task.abort();

    let (stdout, t1) = finish(&so, max, tail);
    let (stderr, t2) = finish(&se, max, tail);
    Ok(RunResult { code, stdout, stderr, timed_out, truncated: t1 || t2 })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// The tests need an executable that can run a script. `node` is required wherever the TypeScript server is tested;
    /// a missing one is a failure, not a silent skip.
    fn node() -> String {
        let exts: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ""] } else { &[""] };
        for dir in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
            for e in exts {
                let p = dir.join(format!("node{e}"));
                if p.is_file() {
                    return p.to_string_lossy().into_owned();
                }
            }
        }
        panic!("these tests need `node` on PATH (it is also what runs the TypeScript server tests)");
    }
    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }
    fn tmp() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }
    fn run(dir: &Path) -> RunOptions {
        RunOptions::new(dir)
    }

    #[tokio::test]
    async fn returns_exit_code_and_output() {
        let d = tmp();
        let r = spawn_bounded(&node(), &s(&["-e", "console.log('hi'); console.error('err'); process.exit(3)"]), &run(d.path()), &HashMap::new()).await.unwrap();
        assert_eq!(r.code, Some(3));
        assert!(!r.timed_out && !r.truncated);
        assert_eq!(r.stdout.trim(), "hi");
        assert_eq!(r.stderr.trim(), "err");
    }

    #[tokio::test]
    async fn head_mode_keeps_the_first_bytes_tail_mode_the_last() {
        let d = tmp();
        let script = s(&["-e", "process.stdout.write('A'.repeat(1000) + 'MID' + 'B'.repeat(1000))"]);
        let head = spawn_bounded(&node(), &script, &run(d.path()).max_output_bytes(100), &HashMap::new()).await.unwrap();
        assert!(head.truncated);
        assert_eq!(head.stdout, "A".repeat(100));
        let tail = spawn_bounded(&node(), &script, &run(d.path()).max_output_bytes(100).tail(true), &HashMap::new()).await.unwrap();
        assert!(tail.truncated);
        assert_eq!(tail.stdout, "B".repeat(100));
    }

    #[tokio::test]
    async fn a_cut_never_splits_a_multibyte_character() {
        let d = tmp();
        // "✓" is 3 bytes; a cap of 100 is not a multiple of 3, so a naive cut splits one.
        let script = s(&["-e", "process.stdout.write('\\u2713'.repeat(500))"]);
        let head = spawn_bounded(&node(), &script, &run(d.path()).max_output_bytes(100), &HashMap::new()).await.unwrap();
        assert!(head.truncated);
        assert!(!head.stdout.contains('\u{FFFD}'), "head cut produced a replacement character");
        assert_eq!(head.stdout, "\u{2713}".repeat(33));
        let tail = spawn_bounded(&node(), &script, &run(d.path()).max_output_bytes(100).tail(true), &HashMap::new()).await.unwrap();
        assert!(!tail.stdout.contains('\u{FFFD}'), "tail cut produced a replacement character");
        assert_eq!(tail.stdout, "\u{2713}".repeat(33));
    }

    #[tokio::test]
    async fn missing_executable_is_an_error_not_a_hang() {
        let d = tmp();
        assert!(spawn_bounded("definitely-not-a-real-binary-xyz", &[], &run(d.path()), &HashMap::new()).await.is_err());
    }

    /// A leftover process that keeps the pipe open must not make the verdict of a finished run disappear
    /// (MSBuild / VBCSCompiler node-reuse servers do exactly this after `dotnet test`).
    #[tokio::test]
    async fn output_survives_a_leftover_process_holding_the_pipe() {
        let d = tmp();
        let marker = d.path().join("leftover.pid");
        let script = format!(
            "const {{spawn}}=require('child_process');\
             const c=spawn(process.execPath,['-e','require(\"fs\").writeFileSync({:?},String(process.pid));setTimeout(()=>{{}},6000)'],{{stdio:['ignore','inherit','inherit']}});\
             console.log('VERDICT');process.exit(0)",
            marker.to_string_lossy()
        );
        let t0 = std::time::Instant::now();
        let r = spawn_bounded(&node(), &s(&["-e", &script]), &run(d.path()).timeout_ms(20_000), &HashMap::new()).await.unwrap();
        assert!(t0.elapsed() < Duration::from_secs(5), "waited for the leftover process: {:?}", t0.elapsed());
        assert_eq!(r.code, Some(0));
        assert!(!r.timed_out);
        assert_eq!(r.stdout.trim(), "VERDICT", "output was thrown away");
        // clean up the leftover so the temp dir can be removed
        if let Ok(pid) = std::fs::read_to_string(&marker) {
            if cfg!(windows) {
                let _ = std::process::Command::new("taskkill").args(["/F", "/PID", pid.trim()]).output();
            } else {
                let _ = std::process::Command::new("kill").args(["-9", pid.trim()]).output();
            }
        }
    }

    /// The direct child is a launcher that does not put its children in a job object (cmd.exe on Windows, sh elsewhere),
    /// exactly like `cmd /c pnpm.cmd ...` in `exec.rs`.
    #[tokio::test]
    async fn timeout_kills_the_whole_tree() {
        let node = node();
        let d = tmp();
        let hb = d.path().join("heartbeat.txt");
        let grand = d.path().join("grand.js");
        std::fs::write(&grand, format!("const fs=require('fs');setInterval(()=>fs.appendFileSync({:?},'x'),50);", hb.to_string_lossy())).unwrap();
        let (file, argv) = if cfg!(windows) {
            let chain = d.path().join("chain.cmd");
            std::fs::write(&chain, format!("@echo off\r\n\"{}\" \"{}\"\r\n", node, grand.display())).unwrap();
            ("cmd.exe".to_string(), s(&["/d", "/c", &chain.to_string_lossy()]))
        } else {
            let chain = d.path().join("chain.sh");
            std::fs::write(&chain, format!("#!/bin/sh\n\"{}\" \"{}\"\nexit 0\n", node, grand.display())).unwrap();
            ("/bin/sh".to_string(), s(&[&chain.to_string_lossy()]))
        };
        let t0 = std::time::Instant::now();
        let r = spawn_bounded(&file, &argv, &run(d.path()).timeout_ms(1500), &HashMap::new()).await.unwrap();
        assert!(r.timed_out);
        assert!(t0.elapsed() < Duration::from_secs(8));
        tokio::time::sleep(Duration::from_millis(300)).await;
        let size1 = std::fs::metadata(&hb).map(|m| m.len()).unwrap_or(0);
        assert!(size1 > 0, "the grandchild never ran");
        tokio::time::sleep(Duration::from_millis(1000)).await;
        let size2 = std::fs::metadata(&hb).unwrap().len();
        assert_eq!(size1, size2, "grandchild kept writing after the timeout");
    }
}
