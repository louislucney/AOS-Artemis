/** CSDC 开发者设计系统 tokens 子集＋控制台基础样式（web-console/DESIGN.md 为规范记录）。
 * CSDC 7.4 是纯浅色体系：控制台强约束亮色，不跟随系统暗色（用户明确要求统一 CSDC 风格）。
 * 对比度口径：正文级次要文字用 --color-text-secondary（#6E6E73，对白底 ≈5.1:1）；
 * --color-text-tertiary（#86868B，≈3.6:1）仅限装饰/大字号，不得用于正文。
 * 偏差：--color-link-hover 采用 CSDC 链接色 #0066CC（CSDC 原值 #0077ED 对白底 4.3:1，低于 AA）。 */
export const CSDC_TOKENS_CSS = `
:root{
  --color-accent:#FFE600; --color-accent-hover:#FFF9CC; --color-accent-surface:#FFF9CC; --color-accent-subtle:#FFFDE6; --color-accent-border:#FFE600;
  --color-text-primary:#1D1D1F; --color-text-secondary:#6E6E73; --color-text-tertiary:#86868B;
  --color-surface-light:#F5F5F7; --color-surface-white:#FFFFFF; --color-surface-subtle:#EFEFF2;
  --color-border:#D2D2D7; --color-border-subtle:rgba(0,0,0,0.08);
  --color-link:#0066CC; --color-link-hover:#0066CC;
  --color-success:#34C759; --color-success-bg:#EBF9EE; --color-error:#FF3B30; --color-error-bg:#FFEEEE; --color-warning:#FF9500; --color-warning-bg:#FFF8EC;
  --font-family-sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","PingFang SC","Hiragino Sans GB","Helvetica Neue",sans-serif;
  --font-family-mono:"SF Mono",Menlo,Monaco,Consolas,"Fira Code",monospace;
  --font-size-hero:3rem; --font-size-title-1:2.25rem; --font-size-title-2:1.5rem; --font-size-title-3:1.125rem;
  --font-size-body:0.9375rem; --font-size-callout:0.8125rem; --font-size-caption:0.75rem;
  --font-size-xs:var(--font-size-caption); --font-size-sm:var(--font-size-callout); --font-size-base:var(--font-size-body); --font-size-md:var(--font-size-title-3);
  --line-height-tight:1.15; --line-height-title:1.25; --line-height-body:1.55;
  --font-weight-regular:400; --font-weight-medium:500; --font-weight-semibold:600; --font-weight-bold:700;
  --tracking-title:-0.018em; --tracking-body:-0.006em; --tracking-normal:-0.006em; --tracking-tight:-0.022em;
  --radius-xs:6px; --radius-sm:10px; --radius-md:14px; --radius-card:18px; --radius-pill:980px;
  --shadow-card:0 4px 20px rgba(0,0,0,0.04); --shadow-hover:0 10px 30px rgba(0,0,0,0.07);
  --blur-header:blur(20px);
  color-scheme:light;
}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--color-surface-light);color:var(--color-text-primary);
  font-family:var(--font-family-sans);font-size:var(--font-size-body);line-height:var(--line-height-body);
  letter-spacing:var(--tracking-body);-webkit-font-smoothing:antialiased}
a{color:var(--color-link);text-decoration:none}
a:hover{color:var(--color-link-hover);text-decoration:underline}
code,kbd{font-family:var(--font-family-mono);font-size:0.85em}
h1,h2,h3{letter-spacing:var(--tracking-title);line-height:var(--line-height-title)}
h1{font-size:var(--font-size-title-2);font-weight:var(--font-weight-semibold);margin:0 0 12px}
h2{font-size:var(--font-size-title-3);font-weight:var(--font-weight-semibold);margin:0 0 10px}
h3{font-size:var(--font-size-body);font-weight:var(--font-weight-semibold);margin:0 0 8px}
[hidden]{display:none!important}
section[id],details[id],div[id]{scroll-margin-top:84px}

/* ── CSDC 毛玻璃顶栏 ─────────────────────────────────────────────── */
.c-topbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:16px;padding:12px 36px;
  background:rgba(255,255,255,0.85);backdrop-filter:var(--blur-header);-webkit-backdrop-filter:var(--blur-header);
  border-bottom:1px solid var(--color-border-subtle)}
.c-brand{font-weight:var(--font-weight-semibold);font-size:var(--font-size-title-3);letter-spacing:var(--tracking-title);flex-shrink:0}
.c-brand a{display:flex;align-items:center;gap:12px;color:inherit;text-decoration:none}
.c-brand img{height:32px;width:auto;display:block}
.c-brand-product{padding-left:12px;border-left:1px solid var(--color-border);color:var(--color-text-secondary);
  font-size:var(--font-size-callout);font-weight:var(--font-weight-semibold);white-space:nowrap}
.c-topbar-meta{margin-left:auto;color:var(--color-text-secondary);font-size:var(--font-size-callout)}

/* ── CSDC 标准布局：顶栏 + Aside(220) + Main(白) + Footer ──────── */
.c-layout{display:flex;align-items:flex-start;width:100%;max-width:none;margin:0;flex:1 0 auto}
.c-aside{width:220px;flex:0 0 220px;padding:18px 14px;position:sticky;top:72px;align-self:flex-start;
  background:var(--color-surface-light);border-right:1px solid var(--color-border)}
.c-aside nav{display:flex;flex-direction:column;gap:4px}
.c-nav-group-title{padding:8px 10px 6px;font-size:11px;line-height:1.4;color:var(--color-text-secondary);
  font-weight:var(--font-weight-semibold);letter-spacing:.08em;text-transform:uppercase}
.c-nav-item{display:block;padding:8px 12px;border-radius:var(--radius-sm);color:var(--color-text-secondary);
  font-size:var(--font-size-callout);font-weight:var(--font-weight-medium);transition:all .15s ease}
.c-nav-item:hover{background:var(--color-accent-hover);text-decoration:none;color:var(--color-text-primary)}
.c-nav-item[aria-current="page"]{background:var(--color-accent);color:var(--color-text-primary);font-weight:var(--font-weight-semibold)}
.c-main{flex:1;min-width:0;padding:20px 36px 80px;background:var(--color-surface-white)}
.c-main .muted{color:var(--color-text-secondary)}
.c-footer{width:100%;margin-top:auto;padding:14px 36px 24px;background:var(--color-surface-light);border-top:1px solid var(--color-border);
  color:var(--color-text-secondary);font-size:var(--font-size-caption)}

/* ── CSDC 区块与卡片：黄色 Section Header + 白色卡片 ───────────── */
#console-main > section:not(.c-plain):not(.c-card){background:var(--color-surface-white);border:1px solid var(--color-border-subtle);
  border-radius:var(--radius-card);box-shadow:var(--shadow-card);padding:20px 24px 24px;margin:0 0 20px;overflow:hidden}
#console-main > section:not(.c-plain):not(.c-card) > h2:first-child{margin:-20px -24px 18px;padding:12px 22px;
  background:var(--color-accent-surface);border-bottom:1.5px solid var(--color-accent-border);
  border-radius:calc(var(--radius-card) - 1px) calc(var(--radius-card) - 1px) 0 0;
  font-size:17px;font-weight:800;letter-spacing:-.01em;color:var(--color-text-primary)}
#console-main > section.c-plain > h2:first-child{background:var(--color-accent-surface);border:1.5px solid var(--color-accent-border);
  border-radius:var(--radius-md);padding:12px 20px;margin-bottom:16px;font-size:17px;font-weight:800;letter-spacing:-.01em}
.c-card{background:var(--color-surface-white);border:1px solid var(--color-border-subtle);border-radius:var(--radius-card);
  box-shadow:var(--shadow-card);padding:28px;margin:0 0 20px;overflow:hidden}
.c-card-accent{background:var(--color-accent-subtle);border-color:var(--color-accent-border);box-shadow:0 4px 20px rgba(255,230,0,.15)}
.c-card-header{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;
  margin:-28px -28px 20px;padding:12px 22px;background:var(--color-accent-surface);
  border-bottom:1.5px solid var(--color-accent-border)}
.c-card-title{margin:0;font-size:17px;font-weight:800;letter-spacing:-.01em;color:var(--color-text-primary)}
.c-card-subtitle{color:var(--color-text-secondary);font-size:var(--font-size-callout);margin:0 0 14px}
.c-card-actions{float:none;display:flex;gap:8px;flex-wrap:wrap}
.c-card-body::after{content:"";display:block;clear:both}

/* ── CSDC 按钮：胶囊形，主行动黄底 ─────────────────────────────── */
.c-button{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;
  border:1px solid var(--color-border);background:var(--color-surface-white);border-radius:var(--radius-pill);
  padding:5px 12px;font-size:var(--font-size-callout);font-weight:var(--font-weight-semibold);
  line-height:1.2;cursor:pointer;color:var(--color-text-primary);font-family:inherit;white-space:nowrap;
  transition:all .2s cubic-bezier(.16,1,.3,1);text-decoration:none}
.c-button:hover{background:var(--color-accent-hover);border-color:var(--color-accent-hover);color:var(--color-text-primary);text-decoration:none}
.c-button:active{transform:scale(.97)}
.c-button-primary{background:var(--color-accent);border-color:var(--color-accent);font-weight:var(--font-weight-semibold);color:var(--color-text-primary)}
.c-button-primary:hover{background:var(--color-accent-hover);border-color:var(--color-accent-hover);color:var(--color-text-primary);box-shadow:0 2px 12px rgba(255,230,0,.35)}
.c-button-danger{border-color:#B91C1C;color:#B91C1C}
.c-button-danger:hover{background:var(--color-error-bg);border-color:#B91C1C;color:#B91C1C}
button:disabled,.c-button:disabled,input:disabled,select:disabled,textarea:disabled{opacity:.55;cursor:not-allowed}

/* ── CSDC 表格：外层卡片 + 浅灰表头 + 宽松行距 ─────────────────── */
.c-table-scroll-hint{display:none;margin:0 0 6px;color:var(--color-text-secondary);font-size:var(--font-size-caption)}
.c-table-wrap{overflow-x:auto;max-width:100%;background:var(--color-surface-white);
  border:1px solid var(--color-border-subtle);border-radius:var(--radius-card);box-shadow:var(--shadow-card)}
.c-table{width:100%;border-collapse:collapse;font-size:var(--font-size-callout);background:var(--color-surface-white);text-align:left}
.c-table th{background:var(--color-surface-light);padding:14px 22px;font-weight:var(--font-weight-semibold);
  font-size:12px;color:var(--color-text-secondary);border-bottom:1px solid var(--color-border-subtle);
  letter-spacing:.02em;text-transform:uppercase;white-space:nowrap}
.c-table td{padding:16px 22px;border-bottom:1px solid rgba(0,0,0,.05);color:var(--color-text-secondary);vertical-align:top}
.c-table tr:last-child td{border-bottom:none}
.c-table tr:hover td{background:#FAFAFB}
.c-table caption{text-align:left;padding:14px 22px;color:var(--color-text-secondary);font-size:var(--font-size-caption);
  letter-spacing:.02em;text-transform:uppercase;background:var(--color-surface-white)}
.c-table--fixed{table-layout:fixed}
.c-table-scroll .c-table{min-width:1200px}
.c-table-scroll .c-table th:first-child,.c-table-scroll .c-table td:first-child{position:sticky;left:0;z-index:1;background:var(--color-surface-white)}
.c-table-scroll .c-table th:first-child{background:var(--color-surface-light)}
.c-empty-cell{color:var(--color-text-secondary);text-align:center;padding:32px 16px}
.c-nowrap{white-space:nowrap}
.c-run-id{display:block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--color-text-secondary)}
.c-batch-cell{display:flex;flex-direction:column;gap:2px;min-width:0}
.c-batch-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.c-batch-time{color:var(--color-text-secondary);font-size:12px;overflow-wrap:anywhere}
.c-project-link{display:inline-flex;align-items:center;gap:8px;font-weight:var(--font-weight-semibold);color:var(--color-link)}
.c-project-arrow{color:var(--color-text-tertiary);font-size:14px;transition:transform .15s ease,color .15s ease}
.c-project-link:hover .c-project-arrow{transform:translateX(2px);color:var(--color-link)}
#console-main > section:not(.c-plain):not(.c-card) .c-table-wrap,
.c-card .c-table-wrap{border:0;border-radius:0;box-shadow:none;background:transparent}


/* ── 设备页：宽屏双栏、筛选条、空状态 ───────────────────────── */
.c-page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:24px;margin:0 0 22px;min-width:0}
.c-page-head h1{margin:0 0 6px}
.c-page-lede{margin:0;color:var(--color-text-secondary);max-width:72ch}
.c-page-actions{display:flex;gap:8px;flex-wrap:wrap;flex-shrink:0}
.c-stat-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;margin:0 0 22px}
.c-stat-grid .c-stat{min-width:0;padding:18px 22px;gap:4px}
.c-stat-grid .c-stat-value{font-size:var(--font-size-title-1)}
.c-device-layout{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:20px;align-items:start;min-width:0;max-width:100%}
.c-device-main{min-width:0;max-width:100%}
.c-device-aside{display:grid;gap:16px;min-width:0;max-width:100%;scroll-margin-top:90px}
#new-project{scroll-margin-top:90px}
.c-device-aside .c-card{margin:0;padding:20px 22px}
.c-device-aside .c-card-title{font-size:16px;margin:0 0 8px}
.c-filterbar{display:flex;align-items:center;gap:12px 22px;flex-wrap:wrap;padding:12px 16px;margin:0 0 14px;min-width:0;
  background:var(--color-surface-light);border:1px solid var(--color-border-subtle);border-radius:var(--radius-md)}
.c-filter-group{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.c-filter-label{font-size:11px;font-weight:var(--font-weight-semibold);letter-spacing:.08em;text-transform:uppercase;color:var(--color-text-secondary);margin-right:2px}
.c-filterbar .c-button{padding:5px 13px}
.c-filter-count{margin-left:auto;color:var(--color-text-secondary);font-size:var(--font-size-caption);white-space:nowrap}
.c-device-empty{text-align:center;padding:40px 42px;background:var(--color-surface-white)}
.c-device-empty h2{font-size:var(--font-size-title-2);margin:0 0 8px}
.c-empty.c-device-empty p{max-width:62ch;margin:0 auto;color:var(--color-text-secondary);text-align:center}
.c-download-grid{display:grid;gap:8px;margin:2px 0 10px}
.c-download-option{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border:1px solid var(--color-border);border-radius:var(--radius-sm);background:var(--color-surface-white)}
.c-download-copy{display:grid;gap:2px;min-width:0}
.c-download-copy strong{font-size:var(--font-size-callout);font-weight:var(--font-weight-semibold);color:var(--color-text-primary)}
.c-download-copy span{font-size:var(--font-size-caption);color:var(--color-text-secondary);line-height:1.35}
.c-download-option .c-button{flex:none;min-height:32px;padding:4px 10px;font-size:var(--font-size-caption)}
#runner-download{border-color:var(--color-border)}
.c-setup-list{margin:10px 0 14px;padding-left:20px;color:var(--color-text-secondary);font-size:var(--font-size-callout);line-height:1.6}
.c-setup-list li+li{margin-top:6px}
.c-command{margin:0;padding:12px 14px;overflow-x:auto;background:var(--color-surface-light);border:1px solid var(--color-border-subtle);
  border-radius:var(--radius-sm);font-family:var(--font-family-mono);font-size:11px;line-height:1.65;color:var(--color-text-primary);
  white-space:pre-wrap;overflow-wrap:anywhere}
.c-status-legend{margin:8px 0 10px;display:grid;gap:10px}
.c-status-legend>div{display:grid;grid-template-columns:52px minmax(0,1fr);gap:10px;align-items:baseline}
.c-status-legend dt{font-weight:var(--font-weight-semibold);color:var(--color-text-primary);font-size:var(--font-size-callout)}
.c-status-legend dd{margin:0;color:var(--color-text-secondary);font-size:var(--font-size-callout);line-height:1.5}
.c-card-subtitle-tight{margin:0;font-size:var(--font-size-caption)}
.c-device-help{display:block;width:100%;max-width:640px;margin:12px auto 0;text-align:left}
.c-device-help>summary{cursor:pointer;display:flex;width:max-content;margin:0 auto;align-items:center;justify-content:center;list-style:none}
.c-device-help>summary::-webkit-details-marker{display:none}
.c-device-help>summary::before{content:"?";display:inline-grid;place-items:center;width:18px;height:18px;margin-right:7px;border:1px solid currentColor;border-radius:50%;font-size:12px;font-weight:600}
.c-device-help[open]>summary::before{content:"−"}
.c-device-help-body{margin-top:10px;padding:16px 18px;background:var(--color-surface-light);border:1px solid var(--color-border-subtle);border-radius:var(--radius-md)}
.c-device-help-body ol{margin:0 0 12px;padding-left:20px;color:var(--color-text-secondary);font-size:var(--font-size-callout);line-height:1.6}
.c-device-help-body li+li{margin-top:5px}
.c-device-help-body .c-command{margin:0}
.c-device-main .c-table{min-width:900px}
.c-device-main .c-table td{padding-top:18px;padding-bottom:18px}
.c-device-main time{white-space:nowrap}
.c-device-host{display:flex;align-items:center;gap:7px;min-width:0;white-space:nowrap}
.c-device-host code{display:inline-block;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.c-device-hostname{margin-top:4px;color:var(--color-text-secondary);font-size:var(--font-size-caption);overflow-wrap:anywhere}
.c-device-kind{white-space:nowrap}
.c-device-serial{display:block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.c-device-tools{display:flex;flex-wrap:wrap;gap:4px}
.c-device-tools .chip{white-space:nowrap;margin:0}
.c-device-main .c-empty-cell{padding:64px 24px;font-size:var(--font-size-body)}
@media (max-width:1280px){
  .c-device-layout{grid-template-columns:1fr}
  .c-device-aside{grid-template-columns:1fr}
}
@media (max-width:960px){
  .c-stat-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  .c-device-aside{grid-template-columns:1fr}
  .c-page-head{flex-direction:column;gap:10px}
}
@media (max-width:768px){
  .c-stat-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
  .c-stat-grid .c-stat{padding:14px 16px}
  .c-stat-grid .c-stat-value{font-size:var(--font-size-title-2)}
  .c-filter-count{margin-left:0;flex-basis:100%}
  .c-device-empty{padding:24px 18px}
  .c-device-empty h2{font-size:var(--font-size-title-3)}
  .c-filterbar{padding:10px 12px;gap:10px}
  .c-filter-group{width:100%}
  .c-filter-label{flex:0 0 auto}
  .c-device-layout{width:100%}
  .c-page-head h1{font-size:var(--font-size-title-1)}
  .c-page-lede{font-size:var(--font-size-callout)}
  .c-list-search{flex:1 1 100%}
}


/* ── Excel 拖放导入 ───────────────────────────────────────────── */
.c-dropzone{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;padding:26px 20px;border:1.5px dashed var(--color-border);border-radius:var(--radius-md);background:var(--color-surface-light);cursor:pointer;text-align:center;transition:border-color .15s ease,background .15s ease}
.c-dropzone:hover,.c-dropzone:focus-visible,.c-dropzone.is-dragover{border-color:var(--color-accent);background:var(--color-accent-subtle);outline:none}
.c-dropzone-input{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.c-dropzone-title{font-size:var(--font-size-body);font-weight:var(--font-weight-semibold);color:var(--color-text-primary)}
.c-dropzone-hint{font-size:var(--font-size-caption);color:var(--color-text-secondary)}
.c-dropzone-file{margin-top:3px;font-size:var(--font-size-callout);color:var(--color-text-secondary);max-width:100%;overflow-wrap:anywhere}
.c-dropzone-file:not(:empty){color:var(--color-text-primary)}
.c-dropzone:focus-visible{outline:2px solid var(--color-link);outline-offset:2px}
.c-dropzone-actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap}

/* ── 徽章 / 横幅 / 统计贴片 ─────────────────────────────────────── */
.c-badge{display:inline-block;white-space:nowrap;border:1px solid var(--color-border);border-radius:var(--radius-pill);
  padding:2px 10px;font-size:var(--font-size-caption);font-weight:var(--font-weight-medium);color:var(--color-text-secondary);
  background:var(--color-surface-white)}
.c-badge-accent{border-color:var(--color-accent);background:var(--color-accent);color:var(--color-text-primary)}
.c-badge-success{border-color:var(--color-success);background:var(--color-success-bg)}
.c-badge-error{border-color:var(--color-error);background:var(--color-error-bg)}
.c-badge-warning{border-color:var(--color-warning);background:var(--color-warning-bg)}
.c-banner{border-radius:var(--radius-md);padding:12px 16px;margin:0 0 16px;font-size:var(--font-size-callout);overflow-wrap:anywhere}
.c-banner p{margin:4px 0 0}
.c-banner-info{background:var(--color-surface-subtle);border:1px solid var(--color-border)}
.c-banner-accent{background:var(--color-accent-surface);border:1.5px solid var(--color-accent-border)}
.c-banner-warn{background:var(--color-warning-bg);border:1px solid var(--color-warning)}
.c-banner-actions{margin-top:8px;display:flex;gap:8px;flex-wrap:wrap}
.c-stats-row{display:flex;flex-wrap:wrap;gap:12px;align-items:stretch;margin:0 0 18px}
.c-stat{display:inline-flex;flex-direction:column;gap:2px;background:var(--color-surface-white);
  border-radius:var(--radius-md);border:1px solid var(--color-border-subtle);box-shadow:var(--shadow-card);
  padding:14px 20px;min-width:160px;flex:1 1 160px}
.c-stats-row>.c-card{margin-bottom:0;flex:1 1 280px}
.c-stat-label{font-size:var(--font-size-caption);color:var(--color-text-secondary)}
.c-stat-value{font-size:var(--font-size-title-2);font-weight:var(--font-weight-semibold);line-height:1.2;overflow-wrap:anywhere}
.c-stat-hint{font-size:var(--font-size-caption);color:var(--color-text-secondary);overflow-wrap:anywhere}
.c-empty{text-align:center;padding:36px 20px;background:var(--color-surface-white);border-radius:var(--radius-card);border:1px dashed var(--color-border)}
.c-empty p{color:var(--color-text-secondary);margin:6px 0 0}
.c-empty-action{margin-top:14px}

/* ── 表单 / 导航辅助 / 其他 ────────────────────────────────────── */
.c-fieldset{border:0;margin:0;padding:0}
.c-fieldset>legend{font-size:13px;color:var(--color-text-secondary);padding:0;margin-bottom:4px}
.c-main code{overflow-wrap:anywhere}
.c-nav-item-disabled{color:var(--color-text-tertiary);cursor:not-allowed}
.c-nav-item-disabled:hover{background:transparent;text-decoration:none;color:var(--color-text-tertiary)}
.c-flow-callout{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin:0 0 16px;padding:14px 18px;background:var(--color-accent-subtle);border:1px solid var(--color-accent-border);border-radius:var(--radius-md)}
.c-flow-callout strong{display:block;font-size:var(--font-size-body)}
.c-flow-callout p{margin:4px 0 0;color:var(--color-text-secondary);font-size:var(--font-size-callout);max-width:70ch}
.c-flow-callout .c-button{flex:none}
.c-flow-switch{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 16px}
.c-list-toolbar{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin:0 0 16px}
.c-list-toolbar .c-flow-switch{margin:0}
.c-list-search{display:flex;align-items:center;gap:8px;flex:0 1 420px;min-width:240px}
.c-list-search input[type=search]{flex:1;min-width:0}
.c-list-search .c-button{min-height:36px}
.c-flow-option{display:inline-flex;align-items:center;min-height:36px;padding:6px 14px;border:1px solid var(--color-border);border-radius:var(--radius-pill);font-size:var(--font-size-callout);font-weight:var(--font-weight-semibold);color:var(--color-text-secondary);white-space:nowrap}
.c-flow-option.is-active{background:var(--color-accent);border-color:var(--color-accent);color:var(--color-text-primary)}
a.c-flow-option:hover{background:var(--color-accent-hover);border-color:var(--color-accent-hover);color:var(--color-text-primary);text-decoration:none}
.c-tabs{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 14px}
.c-tabs a{padding:5px 14px;border:1px solid var(--color-border);border-radius:var(--radius-pill);font-size:var(--font-size-callout);font-weight:var(--font-weight-medium);color:var(--color-text-secondary)}
.c-tabs a:hover{background:var(--color-accent-hover);text-decoration:none;color:var(--color-text-primary)}
.c-tabs a[aria-current="page"]{background:var(--color-accent);border-color:var(--color-accent);color:var(--color-text-primary);font-weight:var(--font-weight-semibold)}
.c-nav-hint{font-size:12px;color:var(--color-text-secondary);padding:8px 4px;line-height:1.5;white-space:normal;overflow-wrap:anywhere;max-width:100%}
.c-nav-badge{display:inline-block;margin-left:6px;min-width:16px;padding:0 5px;border-radius:var(--radius-pill);background:var(--color-accent);font-size:11px;text-align:center}
.c-confirm-inline{display:inline-flex;align-items:center;gap:6px;background:var(--color-accent-surface);border:1.5px solid var(--color-accent-border);border-radius:var(--radius-sm);padding:5px 10px;font-size:12px;margin-left:8px;flex-wrap:wrap}
.c-search{display:flex;gap:6px;align-items:center;margin-left:16px}
.c-search input[type=search]{padding:6px 10px;border:1px solid var(--color-border);border-radius:var(--radius-sm);background:var(--color-surface-white);color:var(--color-text-primary);font-size:12px;min-width:200px}
.c-search button{padding:5px 12px;font-size:12px}
.c-switcher{margin-left:16px}
.c-switcher select{padding:6px 10px;border:1px solid var(--color-border);border-radius:var(--radius-sm);background:var(--color-surface-white);color:var(--color-text-primary);font-size:12px;max-width:220px}
.c-thumb{height:24px;width:auto;border-radius:4px;vertical-align:middle;margin-right:6px}
.c-artifact-name{font-weight:var(--font-weight-semibold);color:var(--color-text-primary);overflow-wrap:anywhere}
.c-file-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.c-file-chip{display:inline-flex;align-items:center;border:1px solid var(--color-border);border-radius:var(--radius-pill);padding:2px 9px;font-size:11px;line-height:1.6;color:var(--color-text-secondary);background:var(--color-surface-white);text-decoration:none}
.c-file-chip:hover{border-color:var(--color-accent-border);background:var(--color-accent-hover);color:var(--color-text-primary);text-decoration:none}
.c-file-chip-source{border-style:dashed}
.c-path{color:var(--color-text-secondary);font-size:12px;overflow-wrap:anywhere}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
dialog.c-modal{position:fixed;inset:0;margin:auto;width:min(680px,calc(100vw - 32px));max-height:min(85vh,820px);padding:0;border:0;border-radius:var(--radius-card);background:var(--color-surface-white);color:var(--color-text-primary);box-shadow:0 24px 80px rgba(0,0,0,.28);overflow:auto}
dialog.c-modal::backdrop{background:rgba(0,0,0,.45)}
.c-modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 24px;border-bottom:1px solid var(--color-border-subtle);position:sticky;top:0;background:var(--color-surface-white);z-index:1}
.c-modal-head h2{margin:0;font-size:var(--font-size-title-3);letter-spacing:var(--tracking-title)}
.c-modal-body{padding:22px 24px 24px}
.c-modal-form{display:grid;gap:18px}
.c-modal-field{display:grid;gap:6px;min-width:0}
.c-modal-field>span:first-child{font-size:12px;font-weight:var(--font-weight-semibold);letter-spacing:.02em;color:var(--color-text-secondary)}
.c-modal-field input,.c-modal-field select{width:100%;min-width:0}
.c-modal-fieldset{border:0;padding:0;margin:0;display:grid;gap:6px;min-width:0}
.c-modal-fieldset legend{font-size:12px;font-weight:var(--font-weight-semibold);letter-spacing:.02em;color:var(--color-text-secondary);padding:0}
.c-modal-checks{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.c-modal-check{display:inline-flex;align-items:center;gap:8px;min-height:40px;padding:0 14px;border:1px solid var(--color-border);border-radius:var(--radius-sm);background:var(--color-surface-white);font-size:var(--font-size-callout);color:var(--color-text-primary);white-space:nowrap;cursor:pointer;transition:background .12s ease,border-color .12s ease}
.c-modal-check:hover{background:var(--color-accent-hover);border-color:var(--color-accent-border)}
.c-modal-check:has(input:checked){background:var(--color-accent-subtle);border-color:var(--color-accent-border);font-weight:var(--font-weight-semibold)}
.c-modal-check:focus-within{outline:2px solid var(--color-link);outline-offset:2px}
.c-modal-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 18px}
.c-modal-hint{font-size:var(--font-size-caption);color:var(--color-text-secondary);line-height:1.4}
.c-modal-status{margin:0;font-size:var(--font-size-caption);color:var(--color-text-secondary)}
.c-modal-status:empty{display:none}
.c-modal-actions{display:flex;justify-content:flex-end;gap:8px;padding-top:16px;border-top:1px solid var(--color-border-subtle)}
@media (max-width:768px){
  dialog.c-modal{width:calc(100vw - 24px);max-height:90vh}
  .c-modal-body{padding:18px 16px 20px}
}
@media (max-width:560px){
  .c-modal-grid{grid-template-columns:1fr}
}
details.c-details{margin:16px 0;border:1px solid var(--color-border);border-radius:var(--radius-sm);padding:10px 14px;background:var(--color-surface-white)}
details.c-details>summary{cursor:pointer;font-size:14px;font-weight:var(--font-weight-medium);padding:4px 0}
::placeholder{color:var(--color-text-secondary);opacity:1}
.bulk-tools{display:flex;gap:8px;align-items:center;margin:8px 0}
#console-shortcuts{display:none;margin:0 0 16px}
body.c-shortcuts-open #console-shortcuts{display:block}
.c-kbd{display:inline-block;border:1px solid var(--color-border);border-radius:var(--radius-xs);padding:0 6px;font-family:var(--font-family-mono);font-size:11px;background:var(--color-surface-subtle)}
.dispatch-option{display:inline-flex;align-items:center;gap:4px;margin-right:12px}
.c-main :where(input:not([type]),input[type=text],input[type=number],input[type=search],input[type=date],input[type=datetime-local],input[type=url],input[type=email],input[type=password],input[type=tel],input[type=time],select,textarea){
  font:inherit;font-size:var(--font-size-callout);line-height:1.3;color:var(--color-text-primary);
  min-height:36px;padding:6px 10px;border:1px solid var(--color-border);border-radius:var(--radius-sm);
  background:var(--color-surface-white);box-sizing:border-box;max-width:100%}
.c-main :where(input[type=checkbox],input[type=radio]){accent-color:var(--color-link);width:16px;height:16px;margin:0;flex:none}
.c-main :where(input,select,textarea):focus-visible{border-color:var(--color-link)}
.c-main textarea{min-height:88px;resize:vertical}
.c-main input[type=file]{font:inherit;font-size:var(--font-size-callout);color:var(--color-text-secondary);max-width:100%}
.c-main input[type=file]::file-selector-button{appearance:none;border:1px solid var(--color-border);background:var(--color-surface-white);
  border-radius:var(--radius-pill);padding:5px 12px;margin-right:10px;font:inherit;font-weight:var(--font-weight-semibold);
  color:var(--color-text-primary);cursor:pointer}
.c-main input[type=file]::file-selector-button:hover{background:var(--color-accent-hover);border-color:var(--color-accent-hover)}
.c-form{display:grid;gap:18px;min-width:0;max-width:none}
.c-form-row{display:grid;grid-template-columns:minmax(16rem,1fr) minmax(11rem,auto);gap:14px 24px;align-items:end}
.c-form-field{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--color-text-secondary);min-width:0;white-space:nowrap}
.c-form-field>input[type=text]{width:100%;min-width:0}
.c-form-field>input[type=number]{width:6rem;min-width:0}
.c-form-field>span{white-space:nowrap}
.c-form-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0}
.c-check-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(10rem,1fr));gap:8px 16px;margin-top:6px}
.c-check-grid>label{display:flex;align-items:center;gap:6px;min-height:32px;min-width:0}
.c-form>p{display:flex;flex-wrap:wrap;align-items:flex-end;gap:12px 20px;margin:0;min-width:0}
.c-form>p>label{display:grid;gap:6px;flex:1 1 15rem;max-width:24rem;min-width:0;font-size:13px;color:var(--color-text-secondary)}
.c-form>p>label> :where(input:not([type=checkbox]):not([type=radio]):not([type=file]),select,textarea){width:100%;min-width:0}
.c-form>p>label.c-form-check{display:inline-flex;align-items:center;gap:6px;flex:0 1 auto;max-width:none;min-height:32px;white-space:nowrap}
.c-form>p>button{flex:none}
.c-form+.c-empty,.c-form+.c-table-wrap{margin-top:18px}
@media (max-width:768px){
  .c-form-row{grid-template-columns:1fr}
  .c-form-field>input[type=number]{width:100%}
}
.c-main h1,.c-main h2,.c-main h3{overflow-wrap:anywhere}
.c-main :where(td,th,summary){overflow-wrap:break-word;word-break:normal}
.c-readiness-lead{color:var(--color-text-secondary);margin:0 0 10px;max-width:75ch}
.c-readiness{list-style:none;margin:0;padding:0}
.c-readiness>li+li{border-top:1px solid var(--color-border-subtle);padding-top:6px}
.c-readiness-item>summary{display:grid;grid-template-columns:26px minmax(110px,150px) minmax(0,1fr) auto auto;gap:4px 12px;align-items:center;min-height:44px;padding:8px 2px;cursor:pointer;list-style:none}
.c-readiness-item>summary::-webkit-details-marker{display:none}
.c-readiness-step{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:50%;background:var(--color-accent-surface);border:1px solid var(--color-accent-border);font-size:12px;font-weight:700;color:var(--color-text-primary)}
.c-readiness-title{font-size:var(--font-size-callout);font-weight:var(--font-weight-semibold);color:var(--color-text-primary)}
.c-readiness-action{font-size:var(--font-size-callout);color:var(--color-text-secondary);min-width:0}
.c-readiness-count{font-size:var(--font-size-caption);color:var(--color-text-secondary);white-space:nowrap}
.c-readiness-toggle{display:inline-flex;align-items:center;gap:4px;font-size:var(--font-size-caption);color:var(--color-link);white-space:nowrap}
.c-readiness-toggle::before{content:"详情"}
.c-readiness-item[open] .c-readiness-toggle::before{content:"收起"}
.c-readiness-toggle::after{content:"";display:inline-block;width:6px;height:6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg);transition:transform .15s ease}
.c-readiness-item[open] .c-readiness-toggle::after{transform:rotate(-135deg)}
.c-readiness-body{padding:0 2px 12px 38px;color:var(--color-text-secondary);font-size:var(--font-size-callout)}
.c-readiness-body p{margin:0 0 6px;max-width:75ch}
.c-readiness-refs{font-size:var(--font-size-caption)}
.c-id{font-size:0.85em;overflow-wrap:anywhere;word-break:break-all}

:focus-visible{outline:2px solid var(--color-link);outline-offset:2px}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
.c-skip-link{position:absolute;left:-9999px;top:0}
.c-skip-link:focus{left:12px;top:8px;background:var(--color-accent);color:var(--color-text-primary);padding:8px 12px;border-radius:var(--radius-sm);z-index:99}

@media (max-width:960px){
  .c-layout{flex-direction:column;align-items:stretch}
  .c-aside{width:100%;flex-basis:auto;position:static;padding:8px 16px;border-right:0;border-bottom:1px solid var(--color-border);background:var(--color-surface-white)}
  .c-aside{min-width:0;max-width:100%}
  .c-aside nav{flex-direction:row;flex-wrap:wrap;overflow-x:visible;gap:6px;min-width:0}
  .c-nav-hint{white-space:normal;overflow-wrap:anywhere;flex:0 0 100%}
  .c-nav-group-title{display:none}
  .c-nav-item{white-space:nowrap}
  .c-main{padding:16px 16px 48px;width:100%;max-width:100%}
  .c-footer{padding:12px 16px 20px}
  .c-topbar{flex-wrap:wrap;row-gap:8px;padding:10px 16px;align-items:flex-start}
  .c-search{margin-left:0;flex:1 1 100%;order:4}
  .c-search input[type=search]{min-width:0;width:100%}
  .c-switcher{margin-left:0;max-width:100%}
  .c-switcher select{max-width:100%}
  .c-card{min-width:0;max-width:100%}
  .c-table-wrap{max-width:100%}
  .c-table-scroll-hint{display:block}
  .c-table-mobile-cards thead{display:none}
  .c-table-mobile-cards tbody tr{display:block;border-bottom:1px solid var(--color-border-subtle);padding:6px 0}
  .c-table-mobile-cards tbody tr:last-child{border-bottom:0}
  .c-table-mobile-cards tbody td{display:flex;gap:12px;justify-content:space-between;border:0;padding:7px 16px;text-align:right}
  .c-table-mobile-cards tbody td::before{content:attr(data-label);flex:0 0 36%;text-align:left;font-weight:var(--font-weight-semibold);color:var(--color-text-secondary)}
  .c-table-mobile-cards tbody td.c-empty-cell{display:block;text-align:center}
  .c-table-mobile-cards tbody td.c-empty-cell::before{display:none}
  .c-topbar-meta{width:100%;max-width:100%;margin-left:0;overflow-wrap:anywhere}
  .c-button{min-height:44px}
  .c-nav-item{padding:10px 8px}
}
@media (max-width:768px){
  html,body{width:100%;overflow-x:hidden}
  .c-topbar{padding:10px 12px}
  .c-brand-product{display:none}
  .c-main{padding:12px 12px 48px}
  #console-main > section:not(.c-plain):not(.c-card){padding:16px;margin-bottom:16px}
  #console-main > section:not(.c-plain):not(.c-card) > h2:first-child{margin:-16px -16px 16px;padding:10px 14px;font-size:16px}
  .c-card{padding:18px 16px;border-radius:var(--radius-md)}
  .c-card-header{margin:-18px -16px 16px;padding:10px 14px}
  .c-card-title{font-size:16px}
  .c-table{min-width:720px}
  .c-table th,.c-table td{padding:12px 14px}
  .c-readiness-item>summary{grid-template-columns:26px minmax(0,1fr) auto;grid-template-areas:"step title count" "step action action" "step toggle toggle";row-gap:2px;align-items:start}
  .c-readiness-step{grid-area:step;grid-row:1 / span 3}
  .c-readiness-title{grid-area:title}
  .c-readiness-action{grid-area:action;font-size:12px}
  .c-readiness-count{grid-area:count}
  .c-readiness-toggle{grid-area:toggle;justify-self:start}
  .c-readiness-body{padding:0 0 12px}
  .c-footer{padding:12px 12px 20px}
}
`;
