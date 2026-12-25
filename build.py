#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
bdy-connect 落地页 / menu 卡片生成器。

约定：
  - 落地页不展示任何图片、不引用任何外部图片文件；页面里每一个图标都是
    base64 内嵌的 SVG data URI（data:image/svg+xml;base64,...），含 favicon。
  - 页面纯静态、无外部字体 / 脚本 / 样式依赖，双击即可打开。
  - 幂等：每次运行覆盖 index.html 与 menu_card.html。

定位：本地 OpenAI 兼容桥 —— 把本机 WorkBuddy 多账号池变成任意支持 OpenAI 接口的
AI 软件都能用的本地端点；WorkBuddy Code 单一出口与 MCP 只是内置目标，不依赖 DSH。

用法：  python build.py
输出：  index.html      —— 无图片的落地页（可单独部署到子网址）
        menu_card.html  —— 供粘贴到 menu 的卡片片段
"""
import base64
import html
from pathlib import Path

HERE = Path(__file__).resolve().parent

# 配色（与 --accent / --teal 对应），SVG 不能吃 CSS 变量，内嵌时烘焙进颜色
ACCENT = "#8fb0ff"
ACCENT_INK = "#0a1428"
TEAL = "#5ed8bd"
MUTED = "#93a2b8"
DIM = "#6c7c97"
GITHUB = "#c3cfe2"


def b64svg(svg: str) -> str:
    """内联 SVG → base64 data URI（页面所有图标的唯一来源）。"""
    return "data:image/svg+xml;base64," + base64.b64encode(svg.encode("utf-8")).decode("ascii")


def icon(paths: str, color: str) -> str:
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" '
        f'stroke="{color}" stroke-width="1.7" stroke-linecap="round" '
        f'stroke-linejoin="round">{paths}</svg>'
    )


PATHS = {
    "plug": '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a6 6 0 0 1-12 0V8z"/>',
    "server": (
        '<rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/>'
        '<line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>'
    ),
    "terminal": '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
    "route": (
        '<circle cx="6" cy="19" r="3"/><circle cx="18" cy="5" r="3"/>'
        '<path d="M6 16V8a4 4 0 0 1 4-4h5"/><path d="M9 19h9"/>'
    ),
    "shuffle": (
        '<polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/>'
        '<polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/>'
        '<line x1="4" y1="4" x2="9" y2="9"/>'
    ),
    "zap": '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    "shield": '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    "cloud": '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
    "arrowLeft": '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
    "arrowRight": '<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>',
    "copy": (
        '<rect x="9" y="9" width="13" height="13" rx="2"/>'
        '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'
    ),
    "github": (
        '<path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61'
        'c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1'
        'S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77'
        'a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22"/>'
    ),
}

IMG = {
    "plug": b64svg(icon(PATHS["plug"], ACCENT)),
    "server": b64svg(icon(PATHS["server"], ACCENT)),
    "serverInk": b64svg(icon(PATHS["server"], ACCENT_INK)),
    "terminal": b64svg(icon(PATHS["terminal"], ACCENT)),
    "terminalTeal": b64svg(icon(PATHS["terminal"], TEAL)),
    "route": b64svg(icon(PATHS["route"], ACCENT)),
    "shuffle": b64svg(icon(PATHS["shuffle"], ACCENT)),
    "zap": b64svg(icon(PATHS["zap"], ACCENT)),
    "shield": b64svg(icon(PATHS["shield"], ACCENT)),
    "cloud": b64svg(icon(PATHS["cloud"], ACCENT)),
    "arrowLeft": b64svg(icon(PATHS["arrowLeft"], MUTED)),
    "arrowRight": b64svg(icon(PATHS["arrowRight"], DIM)),
    "copy": b64svg(icon(PATHS["copy"], MUTED)),
    "github": b64svg(icon(PATHS["github"], GITHUB)),
}

# favicon：深色圆角底 + 蓝色插头
FAVICON = b64svg(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0e141e"/>'
    f'<g fill="none" stroke="{ACCENT}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" '
    f'transform="translate(4 4)">{PATHS["plug"]}</g></svg>'
)


def esc(text: str) -> str:
    return html.escape(text, quote=False)


def code_block(code: str) -> str:
    return (
        '<div class="code"><pre>' + esc(code) + '</pre>'
        '<button class="copy" type="button" data-copy aria-label="复制命令">'
        f'<img alt="" src="{IMG["copy"]}"><span>复制</span></button></div>'
    )


def feature(icon_key: str, title: str, desc: str) -> str:
    return (
        '      <div class="feature">'
        f'<span class="fico"><img alt="" src="{IMG[icon_key]}"></span>'
        f'<h3>{title}</h3><p>{desc}</p></div>'
    )


FEATURES = "\n".join([
    feature("route", "通用兼容 · 任意客户端", "任何支持自定义 OpenAI Base URL 的软件都能接入：桌面客户端、IDE 插件、CLI 与 SDK。"),
    feature("shuffle", "多账号聚合池 · 自动换号", "沿用原版账号池：开启池并显式勾选成员后，遇到 429 / 403 / 401 或网络异常按顺序切换；默认关闭、成员为空时不换号。"),
    feature("server", "自建 OpenAI 桥", "面板自带 /v1/chat/completions 与 /v1/models：流式 SSE 透传、非流式聚合、tool-call 名归一化。"),
    feature("terminal", "真实 CLI + MCP", "codebuddy_ask 通过 MCP stdio 真正 spawn 本机 CodeBuddy CLI 跑一轮 agent，复刻原版 cli-bridge。"),
    feature("zap", "独立常驻 · 写锁", "不依赖 DSH 进程；Windows 登录后静默自启，跨进程文件锁让 DSH 与本面板同时改配置也不互相覆盖。"),
    feature("shield", "本地优先 · 不外传", "只绑定 127.0.0.1；令牌仅在官方 API 鉴权时使用，不显示、不落盘、不写日志、不上传。"),
])

TEMPLATE = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#080b11">
<meta name="description" content="bdy-connect：把本机已登录的 WorkBuddy 账号聚合成多账号聚合池，包装成 127.0.0.1:4179 上的本地 OpenAI 兼容接口，给任何支持 OpenAI 接口的 AI 软件用。开启账号池并勾选成员后自动换号、无需反复登录，不依赖 DSH。">
<title>bdy-connect · WorkBuddy 多账号聚合池，给所有 AI 软件用</title>
<link rel="icon" href="{{favicon}}">
<style>
  :root{
    --bg:#080b11; --bg-elev:#0b1018; --surface:#0e141e; --surface-2:#131b28;
    --line:#1a2333; --line-2:#26344b;
    --text:#e9eff8; --muted:#95a2b8; --dim:#74819a;
    --accent:#6f9bff; --accent-strong:#7ea6ff; --accent-ink:#071021;
    --accent-soft:rgba(111,155,255,.11);
    --teal:#4fd1b0; --teal-soft:rgba(79,209,176,.10);
    --code:#c8d5ee;
    --radius:16px;
    --font:"Inter","Segoe UI Variable","Segoe UI",system-ui,-apple-system,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
    --mono:ui-monospace,"Cascadia Code","SFMono-Regular","JetBrains Mono",Consolas,"Liberation Mono",monospace;
  }
  *,*::before,*::after{box-sizing:border-box}
  html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
  body{margin:0;background:var(--bg);color:var(--text);font-family:var(--font);font-size:16px;line-height:1.65;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
  img{display:block}
  a{color:inherit;text-decoration:none}
  p{margin:0}
  ::selection{background:rgba(111,155,255,.35);color:#fff}
  :focus-visible{outline:2px solid var(--accent-strong);outline-offset:2px;border-radius:6px}
  ::-webkit-scrollbar{width:8px;height:8px}
  ::-webkit-scrollbar-track{background:transparent}
  ::-webkit-scrollbar-thumb{background:#22304a;border-radius:99px}
  ::-webkit-scrollbar-thumb:hover{background:#2f4060}

  .wrap{width:min(1120px,calc(100% - 48px));margin-inline:auto}

  /* ---------- 顶栏 ---------- */
  .top{position:sticky;top:0;z-index:40;background:rgba(8,11,17,.95);border-bottom:1px solid var(--line)}
  .top-in{height:62px;display:flex;align-items:center;gap:22px}
  .brand{display:inline-flex;align-items:center;gap:10px;flex:none}
  .brand-mark{width:30px;height:30px;border-radius:9px;background:var(--accent-soft);border:1px solid rgba(111,155,255,.28);display:grid;place-items:center}
  .brand-mark img{width:17px;height:17px}
  .brand-name{font-weight:700;letter-spacing:-.01em;font-size:15.5px}
  .nav{display:flex;align-items:center;gap:2px}
  .nav a{padding:7px 10px;border-radius:8px;color:var(--muted);font-size:13.5px;display:inline-flex;align-items:center;gap:6px;transition:color .15s,background-color .15s;white-space:nowrap}
  .nav a:hover{color:var(--text);background:rgba(255,255,255,.045)}
  .nav a img{width:14px;height:14px;opacity:.9}
  .top-act{margin-left:auto;display:flex;align-items:center;gap:10px}

  .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:42px;padding:0 18px;border-radius:10px;font-size:14px;font-weight:600;letter-spacing:.01em;border:1px solid transparent;white-space:nowrap;cursor:pointer;transition:background-color .15s,border-color .15s,color .15s}
  .btn img{width:16px;height:16px;flex:none}
  .btn-primary{background:var(--accent-strong);color:var(--accent-ink)}
  .btn-primary:hover{background:#9bbaff}
  .btn-ghost{background:transparent;border-color:var(--line-2);color:var(--text)}
  .btn-ghost:hover{border-color:#3d5175;background:rgba(255,255,255,.03)}
  .btn-sm{height:36px;padding:0 14px;font-size:13px;border-radius:9px}

  /* ---------- Hero ---------- */
  .hero{padding:78px 0 72px}
  .hero-grid{display:grid;grid-template-columns:minmax(0,1.12fr) minmax(0,.88fr);gap:56px;align-items:center}
  .kicker{display:inline-flex;align-items:center;gap:9px;font-family:var(--mono);font-size:11.5px;letter-spacing:.14em;text-transform:uppercase;color:var(--accent-strong);margin-bottom:20px}
  .kicker::before{content:"";width:7px;height:7px;border-radius:2px;background:var(--accent)}
  h1{margin:0;font-size:clamp(30px,4vw,47px);line-height:1.16;letter-spacing:-.03em;font-weight:700}
  h1 em{font-style:normal;color:var(--accent-strong)}
  .hero-sub{margin-top:22px;max-width:54ch;font-size:16.5px;line-height:1.75;color:var(--muted)}
  .hero-sub b{color:var(--text);font-weight:600}
  .hero-cta{display:flex;flex-wrap:wrap;gap:12px;margin-top:30px}
  .hero-meta{display:flex;flex-wrap:wrap;gap:8px 20px;margin-top:28px;font-family:var(--mono);font-size:12px;color:var(--dim)}
  .hero-meta span{display:inline-flex;align-items:center;gap:8px;white-space:nowrap}
  .hero-meta span::before{content:"";width:5px;height:5px;border-radius:1px;background:#2d3d58}

  .term{position:relative;background:var(--surface);border:1px solid var(--line-2);border-radius:var(--radius);overflow:hidden}
  .term::before{content:"";position:absolute;left:0;top:0;bottom:0;width:2px;background:var(--accent);z-index:1}
  .term-bar{position:relative;display:flex;align-items:center;height:42px;padding:0 16px 0 18px;border-bottom:1px solid var(--line);background:var(--bg-elev)}
  .term-dots{display:flex;gap:6px}
  .term-dots i{display:block;width:9px;height:9px;border-radius:2px;background:#27344b}
  .term-dots i:last-child{background:var(--accent)}
  .term-title{position:absolute;left:0;right:0;text-align:center;font-family:var(--mono);font-size:11.5px;color:var(--dim);letter-spacing:.02em;pointer-events:none}
  .term-body{padding:18px 20px 20px 22px;font-family:var(--mono);font-size:13px;line-height:1.9;color:var(--code);overflow-x:auto;scrollbar-width:thin;scrollbar-color:#22304a transparent}
  .term-body .cmd{display:block;white-space:nowrap;color:var(--text)}
  .term-body .cmd i{font-style:normal;color:var(--accent);margin-right:8px}
  .kv{display:grid;grid-template-columns:74px minmax(0,1fr);gap:2px 12px;margin:12px 0 0}
  .kv dt{color:var(--dim)}
  .kv dd{margin:0;color:var(--code);white-space:nowrap}
  .kv .ok{color:var(--teal)}
  .term-foot{display:flex;justify-content:space-between;gap:12px;padding:11px 20px 11px 22px;border-top:1px solid var(--line);background:var(--bg-elev);font-family:var(--mono);font-size:11.5px;color:var(--dim)}

  /* ---------- 数字条 ---------- */
  .specs{border-top:1px solid var(--line);border-bottom:1px solid var(--line);background:var(--bg-elev)}
  .specs-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}
  .spec{padding:26px 24px 24px;border-left:1px solid var(--line);min-width:0}
  .spec:first-child{border-left:0;padding-left:0}
  .spec:last-child{padding-right:0}
  .spec b{display:block;font-size:26px;line-height:1.15;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
  .spec span{display:block;margin-top:7px;font-size:13px;color:var(--text)}
  .spec small{display:block;margin-top:2px;font-size:12px;color:var(--dim);line-height:1.5}

  /* ---------- 章节通用 ---------- */
  .section{padding-top:88px}
  section[id]{scroll-margin-top:78px}
  .sec-head{display:flex;align-items:flex-end;justify-content:space-between;gap:20px 40px;margin-bottom:34px;flex-wrap:wrap}
  .eyebrow{margin:0 0 10px;font-family:var(--mono);font-size:11.5px;letter-spacing:.14em;text-transform:uppercase;color:var(--accent-strong)}
  h2{margin:0;font-size:clamp(26px,3.2vw,36px);line-height:1.2;letter-spacing:-.025em;font-weight:700;text-wrap:balance}
  .sec-lead{max-width:50ch;font-size:14px;line-height:1.75;color:var(--muted)}

  /* ---------- 通用接入 ---------- */
  .connect{display:grid;grid-template-columns:minmax(0,1.04fr) minmax(0,.96fr);gap:20px;align-items:stretch}
  .conf{display:flex;flex-direction:column;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}
  .conf-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 22px;border-bottom:1px solid var(--line)}
  .conf-head h3{margin:0;font-size:15.5px;font-weight:650}
  .conf-head span{font-family:var(--mono);font-size:11.5px;color:var(--dim)}
  .conf-row{display:grid;grid-template-columns:88px minmax(0,1fr);gap:12px;align-items:center;padding:14px 22px;border-top:1px solid var(--line)}
  .conf-row:first-of-type{border-top:0}
  .conf-k{font-family:var(--mono);font-size:11.5px;color:var(--dim);letter-spacing:.02em}
  .conf-v{min-width:0}
  .conf-v .code{margin:0;min-height:40px}
  .conf-v .code pre{padding:8px 0;font-size:12.5px;color:var(--text)}
  .conf-v .copy{margin:4px 4px 4px 0;height:30px}
  .conf-txt{display:block;font-size:13px;line-height:1.7;color:var(--muted)}
  .conf-txt code{font-family:var(--mono);font-size:12.5px;color:var(--code);background:rgba(255,255,255,.045);border:1px solid var(--line);padding:1px 5px;border-radius:5px;white-space:nowrap}
  .conf-foot{margin-top:auto;padding:15px 22px;border-top:1px solid var(--line);background:var(--bg-elev);font-size:12.5px;line-height:1.7;color:var(--dim)}
  .conf-foot code{font-family:var(--mono);font-size:11.5px;color:var(--code)}
  .cats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;background:var(--line);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}
  .cat{background:var(--surface);padding:20px 20px 22px;min-width:0}
  .cat h3{display:flex;align-items:center;gap:9px;margin:0 0 8px;font-size:14.5px;font-weight:650;letter-spacing:-.005em}
  .cat h3::before{content:"";width:6px;height:6px;border-radius:2px;background:var(--accent);flex:none}
  .cat p{font-size:12.5px;line-height:1.75;color:var(--muted)}

  /* ---------- 代码块 ---------- */
  .code{display:flex;align-items:center;gap:8px;margin-top:auto;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding-left:14px;min-height:44px}
  .code pre{margin:0;padding:10px 0;flex:1;min-width:0;font-family:var(--mono);font-size:12.5px;line-height:1.6;color:var(--code);white-space:pre-wrap;overflow-wrap:anywhere}
  .copy{flex:none;margin:6px;height:32px;padding:0 11px;border-radius:7px;border:1px solid var(--line-2);background:var(--surface-2);color:var(--muted);font-family:var(--mono);font-size:11.5px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;transition:color .15s,border-color .15s,background-color .15s}
  .copy:hover{color:var(--text);border-color:#3d5175}
  .copy img{width:13px;height:13px;opacity:.9}
  .copy.done{color:var(--teal);border-color:rgba(79,209,176,.42);background:var(--teal-soft)}

  /* ---------- 内置目标 ---------- */
  .routes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}
  .route{position:relative;display:flex;flex-direction:column;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:28px 28px 24px;overflow:hidden;transition:border-color .15s}
  .route:hover{border-color:var(--line-2)}
  .route::before{content:"";position:absolute;left:0;top:0;right:0;height:2px;background:var(--rc)}
  .r1{--rc:var(--accent);--rc-soft:var(--accent-soft);--rc-ink:var(--accent-strong)}
  .r2{--rc:var(--teal);--rc-soft:var(--teal-soft);--rc-ink:var(--teal)}
  .route-top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:22px}
  .route-ico{width:40px;height:40px;border-radius:11px;background:var(--rc-soft);display:grid;place-items:center;flex:none}
  .route-ico img{width:20px;height:20px}
  .tag{display:inline-flex;align-items:center;gap:6px;font-family:var(--mono);font-size:11px;letter-spacing:.04em;padding:4px 9px;border-radius:6px;border:1px solid var(--line-2);color:var(--muted);white-space:nowrap}
  .tag::before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}
  .tag.blue{color:var(--accent-strong);border-color:rgba(111,155,255,.32);background:var(--accent-soft)}
  .tag.teal{color:var(--teal);border-color:rgba(79,209,176,.32);background:var(--teal-soft)}
  .route h3{margin:0 0 4px;font-size:21px;line-height:1.3;letter-spacing:-.015em;font-weight:700}
  .rsub{margin-bottom:14px;font-family:var(--mono);font-size:12px;color:var(--dim)}
  .route > p:not(.rsub){margin-bottom:16px;font-size:14px;line-height:1.75;color:var(--muted)}
  .route ul{list-style:none;margin:0 0 22px;padding:0;display:grid;gap:9px}
  .route li{position:relative;padding-left:16px;font-size:13.5px;line-height:1.65;color:#c3d0e5}
  .route li::before{content:"";position:absolute;left:0;top:.66em;width:5px;height:5px;border-radius:1px;background:var(--rc)}
  .route li code{font-family:var(--mono);font-size:12.5px;color:var(--rc-ink);background:rgba(255,255,255,.04);padding:1px 5px;border-radius:5px;white-space:nowrap}

  /* ---------- 工作原理 ---------- */
  .flow-panel{background:var(--bg-elev);border:1px solid var(--line);border-radius:var(--radius);padding:28px}
  .flow{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1.08fr) auto minmax(0,1fr);align-items:stretch;gap:14px}
  .node{display:flex;flex-direction:column;gap:8px;min-width:0;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:18px}
  .node.mid{background:var(--accent-soft);border-color:rgba(111,155,255,.42)}
  .node-head{display:flex;align-items:center;gap:9px;font-size:14.5px;font-weight:650;letter-spacing:-.005em}
  .node-head img{width:17px;height:17px;flex:none}
  .node p{font-size:12.5px;line-height:1.7;color:var(--muted)}
  .node code{margin-top:auto;padding-top:8px;font-family:var(--mono);font-size:11.5px;color:var(--dim);overflow-wrap:anywhere}
  .node.mid code{color:var(--accent-strong)}
  .flow-arrow{display:grid;place-items:center}
  .flow-arrow img{width:18px;height:18px}
  .flow-note{margin-top:22px;padding-top:16px;border-top:1px solid var(--line);font-size:12.5px;line-height:1.7;color:var(--dim)}

  /* ---------- 核心特性 ---------- */
  .features{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1px;background:var(--line);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}
  .feature{display:flex;flex-direction:column;background:var(--surface);padding:26px 24px 28px}
  .fico{width:36px;height:36px;border-radius:10px;background:var(--accent-soft);display:grid;place-items:center;margin-bottom:18px}
  .fico img{width:18px;height:18px}
  .feature h3{margin:0 0 8px;font-size:16px;font-weight:650;letter-spacing:-.005em}
  .feature p{font-size:13.5px;line-height:1.75;color:var(--muted)}

  /* ---------- 开始使用 ---------- */
  .start{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr);gap:24px;align-items:start}
  .steps{display:grid;gap:14px}
  .step{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:20px 22px}
  .step-head{display:flex;align-items:baseline;gap:12px;margin-bottom:7px}
  .step-n{font-family:var(--mono);font-size:12px;letter-spacing:.06em;color:var(--accent-strong);flex:none}
  .step h3{margin:0;font-size:15.5px;font-weight:650;letter-spacing:-.005em}
  .step p{margin-bottom:12px;font-size:13.5px;line-height:1.75;color:var(--muted)}
  .step p:last-child{margin-bottom:0}
  .step .code{margin-top:0}
  .step code{padding:1px 5px;margin:0 1px;border:1px solid var(--line);border-radius:6px;background:rgba(255,255,255,.045);font-family:var(--mono);font-size:.86em;color:var(--code);white-space:nowrap}

  .api-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}
  .api-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 22px;border-bottom:1px solid var(--line)}
  .api-head h3{margin:0;font-size:15.5px;font-weight:650}
  .api-head span{font-family:var(--mono);font-size:11.5px;color:var(--dim)}
  .api-row{display:grid;grid-template-columns:64px minmax(0,1fr);gap:14px;align-items:start;padding:14px 22px;border-top:1px solid var(--line)}
  .api-row:first-of-type{border-top:0}
  .m{display:inline-block;width:100%;padding:3px 0;text-align:center;border-radius:6px;border:1px solid var(--line-2);font-family:var(--mono);font-size:11px;font-weight:600;letter-spacing:.04em;color:#c6d2e6;background:rgba(255,255,255,.035)}
  .m.get{color:var(--teal);border-color:rgba(79,209,176,.3);background:var(--teal-soft)}
  .m.post{color:var(--accent-strong);border-color:rgba(111,155,255,.3);background:var(--accent-soft)}
  .api-row code{display:block;font-family:var(--mono);font-size:12.5px;color:var(--text);overflow-wrap:anywhere}
  .api-row small{display:block;margin-top:3px;font-size:12.5px;line-height:1.6;color:var(--muted)}
  .api-foot{display:flex;gap:11px;align-items:flex-start;padding:16px 22px;border-top:1px solid var(--line);background:var(--bg-elev)}
  .api-foot img{width:15px;height:15px;flex:none;margin-top:4px}
  .api-foot p{font-size:12.5px;line-height:1.75;color:var(--muted)}
  .api-foot code{font-family:var(--mono);font-size:.94em;color:var(--code);overflow-wrap:anywhere}

  /* ---------- 页脚 ---------- */
  footer{margin-top:88px;border-top:1px solid var(--line);padding:30px 0 40px}
  .foot-in{display:flex;align-items:center;justify-content:space-between;gap:16px 28px;flex-wrap:wrap}
  .foot-l{display:inline-flex;align-items:center;gap:10px;font-size:13px;color:var(--dim)}
  .foot-l img{width:16px;height:16px}
  .foot-l b{color:var(--muted);font-weight:600}
  .foot-r{display:flex;align-items:center;flex-wrap:wrap;gap:8px 20px;font-size:13px;color:var(--dim)}
  .foot-r a{display:inline-flex;align-items:center;gap:6px;color:var(--muted);transition:color .15s}
  .foot-r a:hover{color:var(--text)}
  .foot-r a img{width:13px;height:13px;opacity:.9}

  /* ---------- 响应式 ---------- */
  @media (max-width:1000px){
    .hero{padding:60px 0 56px}
    .hero-grid{grid-template-columns:minmax(0,1fr);gap:40px}
    .term{max-width:620px}
    .connect{grid-template-columns:minmax(0,1fr)}
    .start{grid-template-columns:minmax(0,1fr)}
    .features{grid-template-columns:repeat(2,minmax(0,1fr))}
  }
  @media (max-width:960px){
    .nav{display:none}
  }
  @media (max-width:900px){
    .routes{grid-template-columns:minmax(0,1fr)}
    .flow{grid-template-columns:minmax(0,1fr)}
    .flow-arrow{transform:rotate(90deg);padding:2px 0}
  }
  @media (max-width:720px){
    .wrap{width:calc(100% - 32px)}
    .hide-sm{display:none}
    .section{padding-top:64px}
    .specs-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
    .spec,.spec:first-child,.spec:last-child{padding:20px 16px}
    .spec:nth-child(odd){border-left:0;padding-left:0}
    .spec:nth-child(even){padding-right:0}
    .spec:nth-child(n+3){border-top:1px solid var(--line)}
    .spec b{font-size:23px}
    footer{margin-top:64px}
  }
  @media (max-width:620px){
    .hero-meta{gap:8px 14px}
    h1{font-size:clamp(23px,7.2vw,32px)}
    .features{grid-template-columns:minmax(0,1fr)}
    .flow-panel{padding:18px}
    .route{padding:22px 20px 18px}
    .route h3{font-size:19px}
    .step{padding:18px}
    .term-body{font-size:12.5px;padding:16px 16px 18px 18px}
    .kv{grid-template-columns:66px minmax(0,1fr)}
    .term-foot{padding:10px 16px 10px 18px}
    .api-row,.api-head,.api-foot,.conf-head,.conf-row,.conf-foot{padding-left:18px;padding-right:18px}
  }
  @media (max-width:520px){
    .cats{grid-template-columns:minmax(0,1fr)}
    .conf-row{grid-template-columns:minmax(0,1fr);gap:4px;align-items:start}
  }
  @media (prefers-reduced-motion:reduce){
    html{scroll-behavior:auto}
    *,*::before,*::after{transition:none!important}
  }
</style>
</head>
<body>
<header class="top">
  <div class="wrap top-in">
    <a class="brand" href="#top" aria-label="bdy-connect 首页">
      <span class="brand-mark"><img alt="" src="{{plug}}"></span>
      <span class="brand-name">bdy-connect</span>
    </a>
    <nav class="nav" aria-label="页面导航">
      <a href="../menu/"><img alt="" src="{{arrowLeft}}">项目集</a>
      <a href="#clients">通用接入</a>
      <a href="#routes">内置目标</a>
      <a href="#flow">工作原理</a>
      <a href="#features">核心特性</a>
      <a href="#start">开始使用</a>
    </nav>
    <div class="top-act">
      <a class="btn btn-ghost btn-sm hide-sm" href="https://github.com/yushichadao/bdy-connect" target="_blank" rel="noopener"><img alt="" src="{{github}}">GitHub</a>
      <a class="btn btn-primary btn-sm" href="http://127.0.0.1:4179/" target="_blank" rel="noopener">打开面板</a>
    </div>
  </div>
</header>

<main id="top">
<section class="hero">
  <div class="wrap hero-grid">
    <div class="hero-copy">
      <p class="kicker">WorkBuddy 多账号聚合池 → Local OpenAI Bridge</p>
      <h1>WorkBuddy 多账号聚合池，<br>给<em>所有 AI 软件</em>用。</h1>
      <p class="hero-sub">bdy-connect 把本机已登录的多个 WorkBuddy 账号<b>聚合成一个池</b>，再包装成 127.0.0.1:4179/v1 的 OpenAI 兼容接口。任何支持自定义 OpenAI 接口的 AI 软件都能直接用这个池：流式与工具调用都在桥内完成；换号沿用原版账号池规则——开启池并勾选成员后才生效。独立运行，<b>不依赖 DSH</b>——WorkBuddy Code 只是其中一个客户端。</p>
      <div class="hero-cta">
        <a class="btn btn-primary" href="http://127.0.0.1:4179/" target="_blank" rel="noopener"><img alt="" src="{{serverInk}}">打开本地面板</a>
        <a class="btn btn-ghost" href="https://github.com/yushichadao/bdy-connect" target="_blank" rel="noopener"><img alt="" src="{{github}}">GitHub 仓库</a>
        <a class="btn btn-ghost" href="https://cub3d-editor.cn/bdy-context/downloads/bdy-connect-v0.2.5.tar.gz">下载 v0.2.5 包（62MB）</a>
      </div>
      <div class="hero-meta" aria-label="项目信息">
        <span>Windows</span><span>Node ≥ 18</span><span>OpenAI 兼容</span><span>仅监听 127.0.0.1</span>
      </div>
    </div>
    <div class="term" aria-label="启动示例">
      <div class="term-bar">
        <span class="term-dots" aria-hidden="true"><i></i><i></i><i></i></span>
        <span class="term-title">powershell — bdy-connect</span>
      </div>
      <div class="term-body">
        <span class="cmd"><i>$</i>node bin/cli.mjs open</span>
        <dl class="kv">
          <dt>panel</dt><dd>http://127.0.0.1:4179/</dd>
          <dt>base_url</dt><dd>http://127.0.0.1:4179/v1</dd>
          <dt>api_key</dt><dd>任意占位（不校验）</dd>
          <dt>models</dt><dd>/v1/models · 流式 · tool-call</dd>
          <dt>status</dt><dd class="ok">running</dd>
        </dl>
      </div>
      <div class="term-foot"><span>OpenAI 兼容 · SSE 流式</span><span>127.0.0.1 回环</span></div>
    </div>
  </div>
</section>

<section class="specs" aria-label="关键数字">
  <div class="wrap specs-grid">
    <div class="spec"><b>任意</b><span>OpenAI 兼容客户端</span><small>桌面端 / IDE / CLI / SDK</small></div>
    <div class="spec"><b>多账号</b><span>聚合池</span><small>开启并勾选成员 · 429 / 403 / 401 换号</small></div>
    <div class="spec"><b>4179</b><span>本地端点</span><small>/v1/chat/completions · 仅回环</small></div>
    <div class="spec"><b>0</b><span>DSH 运行时依赖</span><small>独立进程，不启动 DSH 也能跑</small></div>
  </div>
</section>

<section class="section" id="clients">
  <div class="wrap">
    <div class="sec-head">
      <div>
        <p class="eyebrow">01 — 通用接入</p>
        <h2>填三个字段，什么客户端都能连</h2>
      </div>
      <p class="sec-lead">不需要专门适配或插件：只要软件支持自定义 OpenAI Base URL，就能直接用上本机桥。</p>
    </div>
    <div class="connect">
      <div class="conf">
        <div class="conf-head"><h3>客户端接入配置</h3><span>OpenAI Compatible</span></div>
        <div class="conf-row">
          <span class="conf-k">Base URL</span>
          <div class="conf-v">{{code_base}}</div>
        </div>
        <div class="conf-row">
          <span class="conf-k">API Key</span>
          <div class="conf-v"><span class="conf-txt">任意非空占位即可，本机桥不校验（只接受回环 Host）。</span></div>
        </div>
        <div class="conf-row">
          <span class="conf-k">Model</span>
          <div class="conf-v"><span class="conf-txt">从 <code>GET /v1/models</code> 返回的列表里选；实际调用的模型以面板当前选定为准。</span></div>
        </div>
        <div class="conf-foot">覆盖 <code>GET /v1/models</code> 与 <code>POST /v1/chat/completions</code>：流式 SSE、非流式聚合、tool-call；embeddings、图像、音频等其它接口不在桥内。</div>
      </div>
      <div class="cats">
        <div class="cat"><h3>桌面 AI 客户端</h3><p>Chatbox · Cherry Studio · ChatWise · Open WebUI 等，添加自定义 OpenAI 提供商即可。</p></div>
        <div class="cat"><h3>IDE 与编程插件</h3><p>Cline · Continue · Roo Code · 自定义模型端点，支持 tool-call 就能用。</p></div>
        <div class="cat"><h3>CLI 与脚本</h3><p>Aider · OpenAI CLI · curl · 自写脚本，改一个 Base URL 就能切过来。</p></div>
        <div class="cat"><h3>SDK 与框架</h3><p>openai-python · openai-node · LangChain 等，把 baseURL 指向本机即可。</p></div>
      </div>
    </div>
  </div>
</section>

<section class="section" id="routes">
  <div class="wrap">
    <div class="sec-head">
      <div>
        <p class="eyebrow">02 — 内置目标</p>
        <h2>WorkBuddy Code 与 MCP，只是一步到位</h2>
      </div>
      <p class="sec-lead">通用接口是主体；如果正好在用 WorkBuddy Code 或 MCP 客户端，面板还提供两种少填配置的内置接入。</p>
    </div>
    <div class="routes">
      <article class="route r1">
        <div class="route-top">
          <span class="route-ico"><img alt="" src="{{route}}"></span>
          <span class="tag blue">WorkBuddy Code · 可选</span>
        </div>
        <h3>单一出口 · WorkbuddyConnector</h3>
        <p class="rsub">~/.codebuddy/models.json</p>
        <p>面板「接入路线」页把一条 <code>id = name = WorkbuddyConnector</code> 的记录写进 WorkBuddy Code 配置，写入前自动备份。CB 里选中它即可——它和任何 OpenAI 客户端走的是同一个本机桥。</p>
        <ul>
          <li>指向本机 <code>/v1/chat/completions</code>，不是另一套实现</li>
          <li>真实模型由面板决定，CB 会话之间共用同一个模型</li>
          <li>不用 WorkBuddy Code 的话，整张卡都可以跳过</li>
        </ul>
        {{code_route1}}
      </article>
      <article class="route r2">
        <div class="route-top">
          <span class="route-ico"><img alt="" src="{{terminalTeal}}"></span>
          <span class="tag teal">MCP · 任意 MCP 客户端</span>
        </div>
        <h3>真实 CLI 工具 · codebuddy_ask</h3>
        <p class="rsub">MCP stdio · bin/mcp.mjs</p>
        <p>bin/mcp.mjs 是 codebuddy_ask 的 MCP stdio server，忠实复刻原版 cli-bridge：参数校验、工作目录边界、凭据故障转移、stream-json 帧驱动。调用时真正 spawn 本机 CodeBuddy CLI 跑一轮 agent，不限于 WorkBuddy Code。</p>
        <ul>
          <li>命令 <code>node &lt;项目目录&gt;/bin/mcp.mjs</code>，任何支持 MCP stdio 的客户端都能挂载</li>
          <li>换号判定除 401 外也认 429 限流——唯一刻意偏离原版之处</li>
          <li>不是假桥：真正调用本机安装的 CodeBuddy CLI，产出完整一轮结果</li>
        </ul>
        {{code_route2}}
      </article>
    </div>
  </div>
</section>

<section class="section" id="flow">
  <div class="wrap">
    <div class="sec-head">
      <div>
        <p class="eyebrow">03 — 工作原理</p>
        <h2>一次请求的路径</h2>
      </div>
      <p class="sec-lead">前两段都在本机回环内完成，只有最后一段从 bdy-connect 发往 WorkBuddy 官方 API。</p>
    </div>
    <div class="flow-panel">
      <div class="flow">
        <div class="node">
          <div class="node-head"><img alt="" src="{{terminal}}">任意 AI 软件</div>
          <p>OpenAI 客户端、IDE 插件、SDK、脚本或 MCP 客户端；WorkBuddy Code 只是其中一种。</p>
          <code>http://127.0.0.1:4179/v1</code>
        </div>
        <div class="flow-arrow" aria-hidden="true"><img alt="" src="{{arrowRight}}"></div>
        <div class="node mid">
          <div class="node-head"><img alt="" src="{{plug}}">bdy-connect</div>
          <p>统一选定模型、调用多账号聚合池（开启并勾选成员后 429 / 403 / 401 自动换号），并在桥内做 OpenAI 协议转换。</p>
          <code>127.0.0.1:4179 · 本机回环</code>
        </div>
        <div class="flow-arrow" aria-hidden="true"><img alt="" src="{{arrowRight}}"></div>
        <div class="node">
          <div class="node-head"><img alt="" src="{{cloud}}">WorkBuddy 官方模型</div>
          <p>凭据取自本机 vault 的多账号池，直连官方 API，不经过第三方。</p>
          <code>/v2/chat/completions</code>
        </div>
      </div>
      <p class="flow-note">真实模型是全局单值：所有客户端共用「会话入口」当前选定的模型（请求里的 model 仅回显，不参与选择）。账号池按顺序容错：一个账号触发 429 / 403 或网络异常时自动切到下一个。</p>
    </div>
  </div>
</section>

<section class="section" id="features">
  <div class="wrap">
    <div class="sec-head">
      <div>
        <p class="eyebrow">04 — 核心特性</p>
        <h2>原版面板，外面加两层</h2>
      </div>
      <p class="sec-lead">不改上游一行逻辑：app/dsh-client.js 就是上游 lib/client.js 的逐字节副本，适配层全部在 app、lib、bin 与 server.mjs。</p>
    </div>
    <div class="features">
{{features}}
    </div>
  </div>
</section>

<section class="section" id="start">
  <div class="wrap">
    <div class="sec-head">
      <div>
        <p class="eyebrow">05 — 开始使用</p>
        <h2>三步接入，全部在本机</h2>
      </div>
      <p class="sec-lead">只需要 Node.js ≥ 18 与已登录的 WorkBuddy；原版客户端与依赖已随项目提供，无需 npm install。</p>
    </div>
    <div class="start">
      <div class="steps">
        <div class="step">
          <div class="step-head"><span class="step-n">01</span><h3>启动本地桥</h3></div>
          <p>默认打开 http://127.0.0.1:4179/。Windows 也可双击「打开面板.bat」，或把 <code>bin/start-hidden.vbs</code> 放进「启动」文件夹实现登录后静默自启。</p>
          {{code_open}}
        </div>
        <div class="step">
          <div class="step-head"><span class="step-n">02</span><h3>选定模型</h3></div>
          <p>在面板「会话入口」点选要用的模型，全局单值，所有客户端共用。想顺手接入 WorkBuddy Code，可在「接入路线」写入单一出口（写入前自动备份 <code>~/.codebuddy/models.json</code>）。</p>
        </div>
        <div class="step">
          <div class="step-head"><span class="step-n">03</span><h3>接入任意 AI 软件</h3></div>
          <p>在客户端里填 Base URL <code>http://127.0.0.1:4179/v1</code>、API Key 任意占位，Model 从 <code>/v1/models</code> 选择。MCP 客户端可挂 <code>codebuddy_ask</code>，命令 <code>node &lt;项目目录&gt;/bin/mcp.mjs</code>，重启后生效。</p>
          {{code_verify}}
        </div>
      </div>
      <aside class="api-card" aria-label="本地接口">
        <div class="api-head"><h3>本地接口</h3><span>127.0.0.1:4179</span></div>
        <div class="api-row"><span class="m get">GET</span><div><code>/healthz</code><small>桥健康状态：账号数量与配置来源</small></div></div>
        <div class="api-row"><span class="m get">GET</span><div><code>/v1/models</code><small>模型目录：当前出口 + 已拉取的模型</small></div></div>
        <div class="api-row"><span class="m post">POST</span><div><code>/v1/chat/completions</code><small>OpenAI 兼容对话：流式 / 非流式 / tool-call</small></div></div>
        <div class="api-row"><span class="m mcp">MCP</span><div><code>codebuddy_ask</code><small>MCP stdio：调用真实 CLI 跑一轮 agent</small></div></div>
        <div class="api-foot"><img alt="" src="{{shield}}"><p>接口只监听 127.0.0.1；令牌仅在向 WorkBuddy 官方 API 鉴权时使用，不写日志、不外传。配置写入 <code>~/.dsh/profiles/*/cordis.patch.yml</code>，写前自动备份。</p></div>
      </aside>
    </div>
  </div>
</section>
</main>

<footer>
  <div class="wrap foot-in">
    <div class="foot-l"><img alt="" src="{{plug}}"><span><b>bdy-connect</b> · WorkBuddy 多账号聚合池 → 给所有 AI 软件用的本地 OpenAI 接口</span></div>
    <div class="foot-r">
      <a href="../menu/"><img alt="" src="{{arrowLeft}}">返回项目集</a>
      <a href="https://github.com/yushichadao/bdy-connect" target="_blank" rel="noopener"><img alt="" src="{{github}}">GitHub</a>
      <a href="https://github.com/dingminhua/dsh-connect-workbuddy" target="_blank" rel="noopener">上游 dsh-connect-workbuddy</a>
      <span>© Yushichadao · MIT</span>
    </div>
  </div>
</footer>

<script>
(function(){
  var btns = document.querySelectorAll('[data-copy]');
  function copyText(text){
    if(navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function(resolve, reject){
      var ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly','');
      ta.style.position = 'fixed'; ta.style.top = '-999px'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy') ? resolve() : reject(); }
      catch(e){ reject(e); }
      finally { document.body.removeChild(ta); }
    });
  }
  btns.forEach(function(btn){
    btn.addEventListener('click', function(){
      var box = btn.closest('.code'), pre = box && box.querySelector('pre');
      if(!pre) return;
      var label = btn.querySelector('span');
      copyText(pre.textContent.trim()).then(function(){
        btn.classList.add('done'); label.textContent = '已复制';
        clearTimeout(btn._t);
        btn._t = setTimeout(function(){ btn.classList.remove('done'); label.textContent = '复制'; }, 1600);
      }).catch(function(){
        label.textContent = '复制失败';
        setTimeout(function(){ label.textContent = '复制'; }, 1600);
      });
    });
  });
})();
</script>
</body>
</html>
"""

VALUES = {
    "favicon": FAVICON,
    "features": FEATURES,
    "code_base": code_block("http://127.0.0.1:4179/v1"),
    "code_route1": code_block("POST http://127.0.0.1:4179/v1/chat/completions"),
    "code_route2": code_block("npm install -g @tencent-ai/codebuddy-code"),
    "code_open": code_block("node bin/cli.mjs open"),
    "code_verify": code_block("curl 127.0.0.1:4179/v1/models"),
}
VALUES.update({k: v for k, v in IMG.items()})

PAGE = TEMPLATE
for key, val in VALUES.items():
    PAGE = PAGE.replace("{{" + key + "}}", val)
assert "{{" not in PAGE, "有未替换的占位符"

(HERE / "index.html").write_text(PAGE, encoding="utf-8")

# menu 卡片片段：图标与落地页同源（base64），href 指向落地页子网址。
# 结构与线上 menu 卡片一致（card-top/num/ico/title/desc/tag）。
MENU_CARD = f"""    <a class="card" href="https://cub3d-editor.cn/bdy-connect/index.html">
      <div class="card-top"><span class="num">53</span><span class="ico"><img class="ico-b64" alt="" src="{IMG['plug']}" style="width:26px;height:26px;display:block"></span></div>
      <p class="title">WorkBuddy 连接</p>
      <p class="desc">把本机 WorkBuddy 多账号聚合成池，变成给所有 AI 软件用的本地 OpenAI 兼容接口：开启池并勾选成员后自动换号，不依赖 DSH。</p>
      <span class="tag">本地 AI 桥</span>
    </a>"""

(HERE / "menu_card.html").write_text(MENU_CARD, encoding="utf-8")

print("OK: index.html / menu_card.html 已生成（图标全部 base64 内嵌，落地页无图片展示）")
