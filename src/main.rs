//! danmu-lite：用 QuickJS 运行原版 danmu_api 的精简运行时。

mod host;

use std::{convert::Infallible, io::Write, net::SocketAddr};

use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Incoming, service::service_fn, Request, Response};
use hyper_util::rt::TokioIo;
use rquickjs::{AsyncContext, AsyncRuntime, CatchResultExt, Function, Object, Promise};

const BUNDLE: &str = include_str!("../js/dist/app.js");
const ENV_EXAMPLE: &str = include_str!("../js/dist/env.example");
const MAX_REQUEST_BODY: usize = 12 * 1024 * 1024;

type Body = Full<bytes::Bytes>;

fn main() {
    if let Err(e) = run() {
        eprintln!("danmu-lite: {e}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    // --run <脚本> 供测试用：执行一个打包好的脚本后退出
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let [flag, script] = args.as_slice() {
        if flag == "--run" {
            let code = std::fs::read_to_string(script)?;
            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            return tokio::task::LocalSet::new().block_on(&runtime, run_script(code));
        }
    }

    // 第一个参数是数据目录（config/.env 与 .cache 放在里面），默认当前目录
    if let Some(dir) = std::env::args().nth(1) {
        if dir == "-h" || dir == "--help" {
            println!("用法: danmu-lite [数据目录]");
            return Ok(());
        }
        std::fs::create_dir_all(&dir)?;
        std::env::set_current_dir(dir)?;
    }
    std::fs::create_dir_all("config")?;
    if !std::path::Path::new("config/.env").exists() {
        std::fs::write("config/.env", ENV_EXAMPLE)?;
        println!("已生成 config/.env");
    }

    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let local = tokio::task::LocalSet::new();
    local.block_on(&runtime, serve())
}

async fn start(code: &str) -> Result<(AsyncContext, u16), Box<dyn std::error::Error>> {
    let rt = AsyncRuntime::new()?;
    rt.set_max_stack_size(4 * 1024 * 1024).await;
    rt.set_gc_threshold(8 * 1024 * 1024).await;
    let context = AsyncContext::full(&rt).await?;
    tokio::task::spawn_local(rt.drive());

    let value: u16 = context.async_with(async |ctx| -> Result<u16, String> {
        host::install(&ctx).catch(&ctx).map_err(|e| e.to_string())?;
        let mut options = rquickjs::context::EvalOptions::default();
        options.strict = false;
        ctx.eval_with_options::<(), _>(code, options).catch(&ctx).map_err(|e| format!("加载脚本失败: {e}"))?;
        let init: Function = ctx.globals().get("__init").catch(&ctx).map_err(|e| e.to_string())?;
        let promise: Promise = init.call(()).catch(&ctx).map_err(|e| format!("初始化失败: {e}"))?;
        promise.into_future::<u16>().await.catch(&ctx).map_err(|e| format!("初始化失败: {e}"))
    })
    .await
    .map_err(|e| format!("初始化失败: {e}"))??;
    Ok((context, value))
}

async fn run_script(code: String) -> Result<(), Box<dyn std::error::Error>> {
    let (_, status) = start(&code).await?;
    std::process::exit(status.into());
}

async fn serve() -> Result<(), Box<dyn std::error::Error>> {
    let (context, port) = start(BUNDLE).await?;

    let listener = match tokio::net::TcpListener::bind(("::", port)).await {
        Ok(l) => l,
        Err(_) => tokio::net::TcpListener::bind(("0.0.0.0", port)).await?,
    };
    println!("danmu-lite 已启动: http://127.0.0.1:{port}");

    let accept = async {
        loop {
            let (stream, peer) = match listener.accept().await {
                Ok(x) => x,
                Err(e) => {
                    eprintln!("accept: {e}");
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    continue;
                }
            };
            let context = context.clone();
            tokio::task::spawn_local(async move {
                let service = service_fn(move |req| handle(context.clone(), peer, req));
                let _ = hyper::server::conn::http1::Builder::new()
                    .timer(hyper_util::rt::TokioTimer::new())
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    };

    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        _ = accept => {}
        _ = tokio::signal::ctrl_c() => {}
        _ = terminate.recv() => {}
    }
    Ok(())
}

fn plain(status: u16, text: &'static str) -> Response<Body> {
    let mut r = Response::new(Full::new(bytes::Bytes::from_static(text.as_bytes())));
    *r.status_mut() = hyper::StatusCode::from_u16(status).unwrap_or(hyper::StatusCode::INTERNAL_SERVER_ERROR);
    r
}

async fn handle(context: AsyncContext, peer: SocketAddr, req: Request<Incoming>) -> Result<Response<Body>, Infallible> {
    let (parts, body) = req.into_parts();
    let body = match Limited::new(body, MAX_REQUEST_BODY).collect().await {
        Ok(b) => b.to_bytes().to_vec(),
        Err(_) => return Ok(plain(413, "Payload Too Large")),
    };
    let headers: Vec<Vec<String>> = parts
        .headers
        .iter()
        .map(|(k, v)| vec![k.to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()])
        .collect();
    let gzip_ok = parts
        .headers
        .get("accept-encoding")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("gzip"));
    let method = parts.method.to_string();
    let target = parts.uri.path_and_query().map_or("/", |p| p.as_str()).to_string();
    let ip = peer.ip().to_canonical().to_string();

    let result = context.async_with(async |ctx| -> Result<(u16, Vec<Vec<String>>, Vec<u8>), String> {
        let call = async {
            let serve: Function = ctx.globals().get("__serve")?;
            let promise: Promise = serve.call((method, target, headers, host::Bytes(body), ip))?;
            let out: Object = promise.into_future().await?;
            Ok::<_, rquickjs::Error>((
                out.get::<_, u16>("status")?,
                out.get::<_, Vec<Vec<String>>>("headers")?,
                out.get::<_, host::Bytes>("body")?.0,
            ))
        };
        call.await.catch(&ctx).map_err(|e| e.to_string())
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));

    let (status, headers, mut data) = match result {
        Ok(x) => x,
        Err(e) => {
            eprintln!("请求处理失败: {e}");
            return Ok(plain(500, "Internal Server Error"));
        }
    };

    let mut builder = Response::builder().status(status);
    let mut content_type = String::new();
    for pair in &headers {
        let [name, value] = pair.as_slice() else { continue };
        let lower = name.to_ascii_lowercase();
        if matches!(lower.as_str(), "content-encoding" | "content-length" | "transfer-encoding" | "connection") {
            continue;
        }
        if lower == "content-type" {
            content_type = value.clone();
        }
        if let Ok(v) = hyper::header::HeaderValue::from_bytes(value.as_bytes()) {
            builder = builder.header(name.as_str(), v);
        }
    }
    let textual = ["xml", "json", "text"].iter().any(|t| content_type.contains(t));
    if gzip_ok && textual && data.len() > 1024 {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        if encoder.write_all(&data).is_ok() {
            if let Ok(compressed) = encoder.finish() {
                data = compressed;
                builder = builder.header("content-encoding", "gzip");
            }
        }
    }
    Ok(builder
        .body(Full::new(bytes::Bytes::from(data)))
        .unwrap_or_else(|_| plain(500, "Internal Server Error")))
}
