use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use tycho_desktop_lib::device::{current_platform_arch, sha256_hex};
use tycho_desktop_lib::node_runtime::{
    bootstrap_private_node, hidden_command, install_tycho_tarball, installed_tycho_entry,
    node_binary_name, probe_node_version, system_tar_path,
};

fn spawn_static_http_server(
    routes: Vec<(String, Vec<u8>)>,
) -> (String, std::thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = std::thread::spawn(move || {
        let mut served = 0usize;
        while served < routes.len() {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut req_line = String::new();
            let _ = reader.read_line(&mut req_line);
            let path = req_line
                .split_whitespace()
                .nth(1)
                .unwrap_or("/")
                .to_string();
            loop {
                let mut line = String::new();
                let n = reader.read_line(&mut line).unwrap_or(0);
                if n == 0 || line == "\r\n" || line == "\n" {
                    break;
                }
            }
            if let Some((_, body)) = routes.iter().find(|(p, _)| p == &path) {
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(hdr.as_bytes());
                let _ = stream.write_all(body);
                let _ = stream.flush();
                served += 1;
            } else {
                let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                let _ = stream.flush();
            }
        }
    });
    (format!("http://127.0.0.1:{port}"), handle)
}

fn find_system_node() -> Option<PathBuf> {
    let probe = PathBuf::from(node_binary_name());
    if probe_node_version(&probe).is_some_and(|v| v >= (24, 3, 0)) {
        // Resolve full path via Node itself so we can package the real binary into a clean-install archive.
        let out = hidden_command(probe.as_os_str())
            .args(["-p", "process.execPath"])
            .output()
            .ok()?;
        if out.status.success() {
            let text = String::from_utf8(out.stdout).ok()?;
            let resolved = PathBuf::from(text.trim());
            if resolved.is_file() {
                return Some(resolved);
            }
        }
    }
    None
}

#[test]
fn clean_install_bootstraps_private_node_and_installs_tycho_tarball_without_global_path() {
    let Some(real_node) = find_system_node() else {
        // Node 24 is guaranteed in CI desktop-windows; skip gracefully on minimal Rust-only images.
        return;
    };
    let tar = system_tar_path().expect("system tar must exist");
    let (platform, arch) = current_platform_arch();

    // 1. Package the real node binary into a platform-matching official-style archive and serve over loopback.
    let work = tempfile::tempdir().unwrap();
    let archive_name = match (platform, arch) {
        ("win32", "x64") => "node-v24.99.0-win-x64.zip",
        ("win32", "arm64") => "node-v24.99.0-win-arm64.zip",
        ("darwin", "arm64") => "node-v24.99.0-darwin-arm64.tar.gz",
        ("darwin", "x64") => "node-v24.99.0-darwin-x64.tar.gz",
        ("linux", "x64") => "node-v24.99.0-linux-x64.tar.xz",
        ("linux", "arm64") => "node-v24.99.0-linux-arm64.tar.xz",
        _ => return,
    };
    let folder = archive_name
        .strip_suffix(".zip")
        .or_else(|| archive_name.strip_suffix(".tar.gz"))
        .or_else(|| archive_name.strip_suffix(".tar.xz"))
        .unwrap();
    let stage_node_dir = if platform == "win32" {
        work.path().join("node-pkg").join(folder)
    } else {
        work.path().join("node-pkg").join(folder).join("bin")
    };
    fs::create_dir_all(&stage_node_dir).unwrap();
    let staged_node_bin = stage_node_dir.join(node_binary_name());
    fs::copy(&real_node, &staged_node_bin).unwrap();

    let node_archive_path = work.path().join(archive_name);
    let mut pack_cmd = hidden_command(tar.as_os_str());
    pack_cmd.current_dir(work.path().join("node-pkg"));
    if archive_name.ends_with(".zip") {
        pack_cmd.args(["-a", "-cf"]);
    } else if archive_name.ends_with(".tar.xz") {
        pack_cmd.args(["-cJf"]);
    } else {
        pack_cmd.args(["-czf"]);
    }
    let pack_out = pack_cmd
        .arg(&node_archive_path)
        .arg(folder)
        .output()
        .expect("pack node archive");
    assert!(
        pack_out.status.success(),
        "failed to pack node archive: {}",
        String::from_utf8_lossy(&pack_out.stderr)
    );

    let archive_bytes = fs::read(&node_archive_path).unwrap();
    let archive_sha = sha256_hex(&archive_bytes);
    let sums_body = format!("{archive_sha}  {archive_name}\n").into_bytes();

    let (origin, server) = spawn_static_http_server(vec![
        ("/SHASUMS256.txt".to_string(), sums_body),
        (format!("/{archive_name}"), archive_bytes),
    ]);

    let prefix = tempfile::tempdir().unwrap();
    let installed_node = bootstrap_private_node(
        prefix.path(),
        (24, 3, 0),
        &format!("{origin}/SHASUMS256.txt"),
        &origin,
        "0.2.6",
    )
    .expect("bootstrap_private_node must succeed");
    let _ = server.join();
    assert!(installed_node.starts_with(prefix.path().join("node")));
    assert!(probe_node_version(&installed_node).is_some_and(|v| v >= (24, 3, 0)));

    // 2. Pack a real Tycho release tarball and install it via `install_tycho_tarball` with TYCHO_NO_MODIFY_PATH=1.
    let rel_stage = work.path().join("tycho-rel");
    fs::create_dir_all(rel_stage.join("cli")).unwrap();
    fs::write(
        rel_stage.join("package.json"),
        r#"{"name":"tycho","type":"module","version":"1.6.99-test","engines":{"node":">=24.3.0"}}"#,
    )
    .unwrap();
    // Minimal real Node 24 install-self handler verifying TYCHO_NO_MODIFY_PATH=1 and writing versions/<ver> + current.
    fs::write(
        rel_stage.join("cli").join("main.ts"),
        r#"import { mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const args = process.argv.slice(2);
if (args[0] !== 'install-self') process.exit(2);
if (process.env.TYCHO_NO_MODIFY_PATH !== '1') process.exit(3);
const pIdx = args.indexOf('--prefix');
const prefix = resolve(args[pIdx + 1]);
const verDir = join(prefix, 'versions', '1.6.99-test');
mkdirSync(join(verDir, 'cli'), { recursive: true });
copyFileSync(join(import.meta.dirname, '..', 'package.json'), join(verDir, 'package.json'));
copyFileSync(join(import.meta.dirname, 'main.ts'), join(verDir, 'cli', 'main.ts'));
writeFileSync(join(prefix, 'current'), '1.6.99-test\n');
"#,
    )
    .unwrap();

    let tarball_path = work.path().join("tycho.tar.gz");
    let pack_rel = hidden_command(tar.as_os_str())
        .current_dir(&rel_stage)
        .args(["-czf"])
        .arg(&tarball_path)
        .args(["package.json", "cli/main.ts"])
        .output()
        .expect("pack tycho release tarball");
    assert!(
        pack_rel.status.success(),
        "failed to pack tycho tarball: {}",
        String::from_utf8_lossy(&pack_rel.stderr)
    );

    let entry = install_tycho_tarball(prefix.path(), &installed_node, &tarball_path)
        .expect("install_tycho_tarball must succeed");
    assert_eq!(installed_tycho_entry(prefix.path()).as_deref(), Some(entry.as_path()));
    assert!(entry.ends_with(Path::new("1.6.99-test").join("cli").join("main.ts")));
}
