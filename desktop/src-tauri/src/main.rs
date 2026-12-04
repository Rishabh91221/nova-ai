// Nova AI desktop shell.
//
// The shell starts the Nova server (Node.js) on a free loopback port, waits until it answers,
// and shows the workspace in a window. The server is stopped when the app exits.
// Data lives in the app's data folder, so each user has their own accounts and files.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// The running Node server, so it can be stopped on exit.
struct ServerProcess(Mutex<Option<Child>>);

/// Ask the OS for a free loopback port, then release it for the server to bind.
fn free_port() -> std::io::Result<u16> {
    Ok(TcpListener::bind("127.0.0.1:0")?.local_addr()?.port())
}

/// The folder that holds server/, web/ and package.json: the repository in development,
/// the bundled resources in a installed app.
fn server_root(app: &AppHandle) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR")); // desktop/src-tauri
        return manifest
            .join("..")
            .join("..")
            .canonicalize()
            .map_err(|e| format!("Could not find the Nova repository: {e}"));
    }
    app.path()
        .resource_dir()
        .map_err(|e| format!("Could not find the app resources: {e}"))
}

/// Node.js on PATH, or the path in NOVA_NODE.
fn node_command() -> String {
    std::env::var("NOVA_NODE").unwrap_or_else(|_| "node".to_string())
}

/// Poll the port until something accepts connections, or give up after `timeout`.
fn wait_for_port(port: u16, timeout: Duration) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let start = Instant::now();
    while start.elapsed() < timeout {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok() {
            return true;
        }
        thread::sleep(Duration::from_millis(150));
    }
    false
}

/// Start the server and return the port it listens on.
fn start_server(app: &AppHandle) -> Result<u16, String> {
    let root = server_root(app)?;
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not find the app data folder: {e}"))?
        .join("data");
    fs::create_dir_all(&data_dir).map_err(|e| format!("Could not create {}: {e}", data_dir.display()))?;

    let port = free_port().map_err(|e| format!("No free port: {e}"))?;
    let child = Command::new(node_command())
        .arg(root.join("server").join("src").join("index.js"))
        .current_dir(&root)
        .env("NOVA_HOST", "127.0.0.1")
        .env("NOVA_PORT", port.to_string())
        .env("NOVA_DATA_DIR", &data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| {
            format!(
                "Could not start Node.js ({}). Install Node.js 22.13 or newer, or set NOVA_NODE to its path. {e}",
                node_command()
            )
        })?;
    *app.state::<ServerProcess>().0.lock().unwrap() = Some(child);

    if !wait_for_port(port, Duration::from_secs(20)) {
        return Err("The Nova server did not start within 20 seconds.".to_string());
    }
    Ok(port)
}

fn main() {
    let app = tauri::Builder::default()
        .manage(ServerProcess(Mutex::new(None)))
        .setup(|app| {
            let port = start_server(app.handle())?;
            let url: tauri::Url = format!("http://127.0.0.1:{port}/").parse()?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Nova AI")
                .inner_size(1200.0, 800.0)
                .min_inner_size(800.0, 560.0)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Nova AI desktop app");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Some(mut child) = handle.state::<ServerProcess>().0.lock().unwrap().take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    });
}
