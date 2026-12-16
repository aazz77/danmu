//! 提供给 JS 的宿主能力：网络、定时器、文件、哈希、编解码。
//! JS 侧通过全局对象 `__host` 调用，Web/Node 接口在 js/runtime 里用它们拼出来。

use std::{
    cell::RefCell,
    collections::HashMap,
    io::Read,
    time::{Duration, UNIX_EPOCH},
};

use rquickjs::{
    function::{Async, Func},
    Ctx, Error, FromJs, IntoJs, Object, Result, TypedArray, Value,
};
use tokio::sync::oneshot;

/// 在 Rust 与 JS 之间传递字节（对应 Uint8Array）。
pub struct Bytes(pub Vec<u8>);

impl<'js> FromJs<'js> for Bytes {
    fn from_js(ctx: &Ctx<'js>, value: Value<'js>) -> Result<Self> {
        let array = TypedArray::<u8>::from_js(ctx, value)?;
        // SAFETY: 切片只在这一行内使用，期间不会执行任何 JS
        Ok(Bytes(unsafe { array.as_bytes() }.map(<[u8]>::to_vec).unwrap_or_default()))
    }
}

impl<'js> IntoJs<'js> for Bytes {
    fn into_js(self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        TypedArray::<u8>::new(ctx.clone(), self.0)?.into_js(ctx)
    }
}

fn fail(message: impl ToString) -> Error {
    Error::new_from_js_message("host", "value", message.to_string())
}

thread_local! {
    /// 可取消任务（定时器、请求）的取消端。运行时是单线程的。
    static CANCELS: RefCell<HashMap<u32, oneshot::Sender<()>>> = RefCell::new(HashMap::new());
    static CLIENTS: RefCell<HashMap<(bool, String), reqwest::Client>> = RefCell::new(HashMap::new());
}

fn cancellable(id: u32) -> oneshot::Receiver<()> {
    let (tx, rx) = oneshot::channel();
    CANCELS.with(|c| c.borrow_mut().insert(id, tx));
    rx
}

fn finished(id: u32) {
    CANCELS.with(|c| c.borrow_mut().remove(&id));
}

/// 返回 true 表示时间到，false 表示被 clearTimeout 取消。
async fn sleep(id: u32, ms: f64) -> bool {
    let cancel = cancellable(id);
    let fired = tokio::select! {
        _ = tokio::time::sleep(Duration::from_millis(ms.max(0.0) as u64)) => true,
        _ = cancel => false,
    };
    finished(id);
    fired
}

fn client(manual_redirect: bool, proxy: &str) -> Result<reqwest::Client> {
    let key = (manual_redirect, proxy.to_string());
    if let Some(c) = CLIENTS.with(|c| c.borrow().get(&key).cloned()) {
        return Ok(c);
    }
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .pool_max_idle_per_host(8)
        .pool_idle_timeout(Duration::from_secs(30));
    builder = if manual_redirect {
        builder.redirect(reqwest::redirect::Policy::none())
    } else {
        builder.redirect(reqwest::redirect::Policy::limited(20))
    };
    builder = if proxy.is_empty() {
        builder.no_proxy()
    } else {
        builder.proxy(reqwest::Proxy::all(proxy).map_err(fail)?)
    };
    let built = builder.build().map_err(fail)?;
    CLIENTS.with(|c| c.borrow_mut().insert(key, built.clone()));
    Ok(built)
}

struct FetchResult {
    status: u16,
    status_text: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    error: Option<(String, String)>,
}

impl<'js> IntoJs<'js> for FetchResult {
    fn into_js(self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let o = Object::new(ctx.clone())?;
        if let Some((code, message)) = self.error {
            o.set("errorCode", code)?;
            o.set("error", message)?;
            return Ok(o.into_value());
        }
        o.set("status", self.status)?;
        o.set("statusText", self.status_text)?;
        o.set("url", self.url)?;
        let headers: Vec<Vec<String>> = self.headers.into_iter().map(|(k, v)| vec![k, v]).collect();
        o.set("headers", headers)?;
        o.set("body", Bytes(self.body))?;
        Ok(o.into_value())
    }
}

impl FetchResult {
    fn failed(code: &str, message: impl ToString) -> Self {
        FetchResult {
            status: 0,
            status_text: String::new(),
            url: String::new(),
            headers: Vec::new(),
            body: Vec::new(),
            error: Some((code.into(), message.to_string())),
        }
    }
}

const MAX_RESPONSE: usize = 64 * 1024 * 1024;

async fn do_fetch(
    method: String,
    url: String,
    headers: Vec<Vec<String>>,
    body: Option<Bytes>,
    manual_redirect: bool,
    proxy: String,
) -> FetchResult {
    let client = match client(manual_redirect, &proxy) {
        Ok(c) => c,
        Err(e) => return FetchResult::failed("EPROXY", e),
    };
    let method = match reqwest::Method::from_bytes(method.as_bytes()) {
        Ok(m) => m,
        Err(e) => return FetchResult::failed("EINVAL", e),
    };
    let mut request = client.request(method, &url);
    for pair in &headers {
        let [name, value] = pair.as_slice() else { continue };
        // accept-encoding 由 reqwest 设置，这样它才会自动解压
        if name.eq_ignore_ascii_case("accept-encoding") || name.eq_ignore_ascii_case("content-length") {
            continue;
        }
        // 按原始字节发送，Cookie 里的非 ASCII 字符不至于让整个请求失败
        if let Ok(v) = reqwest::header::HeaderValue::from_bytes(value.as_bytes()) {
            request = request.header(name.as_str(), v);
        }
    }
    if let Some(Bytes(b)) = body {
        request = request.body(b);
    }
    let classify = |e: reqwest::Error| {
        let code = if e.is_timeout() {
            "ETIMEDOUT"
        } else if e.is_connect() {
            "ECONNREFUSED"
        } else {
            "ECONNRESET"
        };
        let mut message = e.to_string();
        let mut source = std::error::Error::source(&e);
        while let Some(s) = source {
            message = format!("{message}: {s}");
            source = s.source();
        }
        FetchResult::failed(code, message)
    };
    let mut response = match request.send().await {
        Ok(r) => r,
        Err(e) => return classify(e),
    };
    let status = response.status();
    let final_url = response.url().to_string();
    let headers = response
        .headers()
        .iter()
        .map(|(k, v)| (k.to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
        .collect();
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len() + chunk.len() > MAX_RESPONSE {
                    return FetchResult::failed("E2BIG", "response larger than 64 MiB");
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(e) => return classify(e),
        }
    }
    FetchResult {
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or("").into(),
        url: final_url,
        headers,
        body,
        error: None,
    }
}

async fn fetch(
    id: u32,
    method: String,
    url: String,
    headers: Vec<Vec<String>>,
    body: Option<Bytes>,
    manual_redirect: bool,
    proxy: String,
) -> FetchResult {
    let cancel = cancellable(id);
    let result = tokio::select! {
        r = do_fetch(method, url, headers, body, manual_redirect, proxy) => r,
        _ = cancel => FetchResult::failed("ABORT", "This operation was aborted"),
    };
    finished(id);
    result
}

fn digest(alg: &str, data: &[u8]) -> Result<Vec<u8>> {
    use sha2::Digest;
    Ok(match alg {
        "md5" => md5::Md5::digest(data).to_vec(),
        "sha1" => sha1::Sha1::digest(data).to_vec(),
        "sha256" => sha2::Sha256::digest(data).to_vec(),
        "sha512" => sha2::Sha512::digest(data).to_vec(),
        "sm3" => sm3::Sm3::digest(data).to_vec(),
        other => return Err(fail(format!("unsupported hash: {other}"))),
    })
}

fn hmac(alg: &str, key: &[u8], data: &[u8]) -> Result<Vec<u8>> {
    use hmac::{Hmac, KeyInit, Mac};
    macro_rules! run {
        ($hash:ty) => {{
            let mut mac = Hmac::<$hash>::new_from_slice(key).map_err(fail)?;
            mac.update(data);
            mac.finalize().into_bytes().to_vec()
        }};
    }
    Ok(match alg {
        "md5" => run!(md5::Md5),
        "sha1" => run!(sha1::Sha1),
        "sha256" => run!(sha2::Sha256),
        "sha512" => run!(sha2::Sha512),
        other => return Err(fail(format!("unsupported hmac: {other}"))),
    })
}

fn decompress(kind: &str, data: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let reader: Box<dyn Read + '_> = match kind {
        "gzip" => Box::new(flate2::read::MultiGzDecoder::new(data)),
        "zlib" => Box::new(flate2::read::ZlibDecoder::new(data)),
        "deflate-raw" => Box::new(flate2::read::DeflateDecoder::new(data)),
        "brotli" => Box::new(brotli::Decompressor::new(data, 4096)),
        other => return Err(fail(format!("unsupported compression: {other}"))),
    };
    reader
        .take(MAX_RESPONSE as u64)
        .read_to_end(&mut out)
        .map_err(fail)?;
    Ok(out)
}

/// 文件错误带上 Node 风格的错误码（ENOENT 等），JS 层据此构造 Error。
fn fs_fail(e: std::io::Error) -> Error {
    use std::io::ErrorKind::*;
    let code = match e.kind() {
        NotFound => "ENOENT",
        AlreadyExists => "EEXIST",
        PermissionDenied => "EACCES",
        _ => "EIO",
    };
    fail(format!("{code}: {e}"))
}

fn write_file(path: String, data: Bytes, flag: String) -> Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    match flag.as_str() {
        "wx" => options.write(true).create_new(true),
        "a" => options.append(true).create(true),
        _ => options.write(true).create(true).truncate(true),
    };
    options
        .open(path)
        .and_then(|mut f| f.write_all(&data.0))
        .map_err(fs_fail)
}

/// [大小, 修改时间毫秒, 是否目录]
fn stat(path: String) -> Result<Vec<f64>> {
    let m = std::fs::metadata(path).map_err(fs_fail)?;
    let mtime = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0.0, |d| d.as_secs_f64() * 1000.0);
    Ok(vec![m.len() as f64, mtime, if m.is_dir() { 1.0 } else { 0.0 }])
}

pub fn install(ctx: &Ctx<'_>) -> Result<()> {
    let h = Object::new(ctx.clone())?;

    h.set("log", Func::from(|line: String| println!("{line}")))?;
    h.set(
        "env",
        Func::from(|| -> Vec<Vec<String>> {
            std::env::vars_os()
                .map(|(k, v)| vec![k.to_string_lossy().into_owned(), v.to_string_lossy().into_owned()])
                .collect()
        }),
    )?;
    h.set(
        "cwd",
        Func::from(|| -> Result<String> {
            Ok(std::env::current_dir().map_err(fs_fail)?.to_string_lossy().into_owned())
        }),
    )?;

    // 常驻内存字节数（Linux），供 process.memoryUsage 使用
    h.set(
        "rss",
        Func::from(|| -> f64 {
            std::fs::read_to_string("/proc/self/status")
                .ok()
                .and_then(|s| {
                    s.lines()
                        .find_map(|l| l.strip_prefix("VmRSS:"))
                        .and_then(|v| v.trim().trim_end_matches(" kB").parse::<f64>().ok())
                })
                .map_or(0.0, |kb| kb * 1024.0)
        }),
    )?;
    h.set("chdir", Func::from(|p: String| std::env::set_current_dir(p).map_err(fs_fail)))?;
    h.set("sleep", Func::from(Async(sleep)))?;
    h.set("fetch", Func::from(Async(fetch)))?;
    h.set(
        "cancel",
        Func::from(|id: u32| {
            if let Some(tx) = CANCELS.with(|c| c.borrow_mut().remove(&id)) {
                let _ = tx.send(());
            }
        }),
    )?;

    h.set("utf8Encode", Func::from(|s: rquickjs::String<'_>| -> Result<Bytes> {
        // 含孤立代理项的字符串按替换字符处理，和浏览器一致
        Ok(Bytes(s.to_string_lossy()?.into_bytes()))
    }))?;
    h.set(
        "decode",
        Func::from(|data: Bytes, label: String| -> Result<String> {
            let encoding = encoding_rs::Encoding::for_label(label.as_bytes())
                .ok_or_else(|| fail(format!("unsupported encoding: {label}")))?;
            Ok(encoding.decode_with_bom_removal(&data.0).0.into_owned())
        }),
    )?;
    h.set(
        "random",
        Func::from(|n: usize| -> Result<Bytes> {
            let mut buf = vec![0u8; n.min(1 << 20)];
            getrandom::fill(&mut buf).map_err(fail)?;
            Ok(Bytes(buf))
        }),
    )?;
    h.set("hash", Func::from(|alg: String, data: Bytes| digest(&alg, &data.0).map(Bytes)))?;
    h.set(
        "hmac",
        Func::from(|alg: String, key: Bytes, data: Bytes| hmac(&alg, &key.0, &data.0).map(Bytes)),
    )?;
    h.set(
        "decompress",
        Func::from(|kind: String, data: Bytes| decompress(&kind, &data.0).map(Bytes)),
    )?;

    h.set("readFile", Func::from(|p: String| std::fs::read(p).map(Bytes).map_err(fs_fail)))?;
    h.set("writeFile", Func::from(write_file))?;
    h.set("exists", Func::from(|p: String| std::path::Path::new(&p).exists()))?;
    h.set("stat", Func::from(stat))?;
    h.set(
        "mkdir",
        Func::from(|p: String, recursive: bool| {
            if recursive { std::fs::create_dir_all(p) } else { std::fs::create_dir(p) }.map_err(fs_fail)
        }),
    )?;
    h.set(
        "readdir",
        Func::from(|p: String| -> Result<Vec<String>> {
            std::fs::read_dir(p)
                .map_err(fs_fail)?
                .map(|e| Ok(e.map_err(fs_fail)?.file_name().to_string_lossy().into_owned()))
                .collect()
        }),
    )?;
    h.set("rename", Func::from(|a: String, b: String| std::fs::rename(a, b).map_err(fs_fail)))?;
    h.set("unlink", Func::from(|p: String| std::fs::remove_file(p).map_err(fs_fail)))?;
    h.set(
        "removeAll",
        Func::from(|p: String| {
            let path = std::path::Path::new(&p);
            if path.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) }
                .map_err(fs_fail)
        }),
    )?;

    ctx.globals().set("__host", h)
}
