// Material Design 3 样式表。
// 颜色/形状/高度/状态层/动效等设计令牌全部在 ./tokens.js（两项目共用的单一事实源），
// 这里只消费 var(--md-*)，不再出现裸的颜色和圆角值。
// 排版用 M3 type scale，形状用 M3 shape scale，动效用 M3 motion 的曲线。
// 全部内联进 HTML，后台整页只消耗 1 次 Worker 请求。
//
// 断点（移动端以 375px 为基准设计）：
//   >840px   左栏 sticky 固定在视口左侧，汉堡按钮隐藏
//   <=840px  左栏收进模态抽屉，顶栏出现汉堡按钮；关闭抽屉时 rail 置 inert（app.js syncNav）
//   <=600px  列表项纵向堆叠、按钮整行、对话框贴边（顶栏压到 60px）

import { MD3_TOKENS_CSS } from './tokens.js';

export const UI_CSS = MD3_TOKENS_CSS + `
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0}
body{
  font-family:Roboto,"Roboto Flex","Noto Sans SC","PingFang SC","Microsoft YaHei",system-ui,-apple-system,"Segoe UI",sans-serif;
  background:var(--md-sys-color-surface);
  color:var(--md-sys-color-on-surface);
  font-size:14px;line-height:1.5;
  -webkit-font-smoothing:antialiased;
  -webkit-tap-highlight-color:transparent;
  overflow-wrap:anywhere;
  transition:background-color var(--dur-m) var(--ease-std),color var(--dur-m) var(--ease-std);
}
body.nav-open,body.dialog-open{overflow:hidden}
:focus-visible{outline:3px solid var(--md-sys-color-primary);outline-offset:2px;border-radius:var(--md-shape-xs)}
svg.i{width:22px;height:22px;display:block;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;flex:0 0 auto}
svg.i.sm{width:18px;height:18px;stroke-width:2}

/* ---------- 动效关键帧 ---------- */
@keyframes fadeUp{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes fadeIn{from{opacity:0}to{opacity:1}}
@keyframes dlgIn{from{opacity:0;transform:translateY(8px) scale(.98)}to{opacity:1;transform:none}}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes popIn{from{opacity:0;transform:scale(.98)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}
}

/* ---------- 排版 M3 type scale ---------- */
.display-s{font-size:36px;line-height:44px;font-weight:400;letter-spacing:0}
.headline-s{font-size:24px;line-height:32px;font-weight:400;margin:0}
.title-l{font-size:22px;line-height:28px;font-weight:400;margin:0}
.title-m{font-size:16px;line-height:24px;font-weight:500;letter-spacing:.15px;margin:0}
.title-s{font-size:14px;line-height:20px;font-weight:500;letter-spacing:.1px;margin:0}
.body-m{font-size:14px;line-height:20px;letter-spacing:.25px}
.body-s{font-size:12px;line-height:16px;letter-spacing:.4px}
.label-l{font-size:14px;line-height:20px;font-weight:500;letter-spacing:.1px}
.label-s{font-size:11px;line-height:16px;font-weight:500;letter-spacing:.5px}
.muted{color:var(--md-sys-color-on-surface-variant)}
.mono{font-family:"Roboto Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.num{font-variant-numeric:tabular-nums}

/* ---------- 顶栏 ---------- */
.topbar{
  position:sticky;top:0;z-index:30;display:flex;align-items:center;gap:8px;
  height:64px;padding:0 12px;
  background:var(--md-sys-color-surface-container);
  color:var(--md-sys-color-on-surface);
  transition:background-color var(--dur-m) var(--ease-std),box-shadow var(--dur-m) var(--ease-std);
}
.topbar .brand{display:flex;align-items:center;gap:8px;font-size:20px;line-height:28px;min-width:0}
.topbar .brand b{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.topbar .brand .mark{color:var(--md-sys-color-primary);display:flex}
.topbar .spacer{flex:1;min-width:8px}
/* 汉堡按钮仅在 >840px 隐藏（左栏常驻）；≤840px 抽屉模式下由下方媒体查询重新显示。
   必须带上 button.icon 提高特异性：后面 button.icon{display:grid} 的 (0,1,1) 会压过单个类名的 (0,1,0)。 */
button.icon.menubtn{display:none}

/* ---------- 骨架 ---------- */
.shell{display:flex;min-height:calc(100vh - 64px)}
.scrim{
  position:fixed;inset:0;z-index:35;background:var(--md-sys-color-scrim);
  opacity:0;visibility:hidden;
  transition:opacity var(--dur-m) var(--ease-std),visibility var(--dur-m) var(--ease-std);
}
.rail{
  width:88px;flex:0 0 88px;padding:12px 0;display:flex;flex-direction:column;gap:4px;align-items:center;
  background:var(--md-sys-color-surface);
  /* 左栏钉在视口左侧：sticky + 高度锁一屏，页面怎么滚都不动，
     railfoot（夜间模式切换）靠 margin-top:auto 常驻左下角；导航条目过多时栏内自滚。 */
  position:sticky;top:64px;height:calc(100vh - 64px);align-self:flex-start;
  overflow-y:auto;overscroll-behavior:contain;
}
.drawerhead{display:none}
.navitem{
  width:72px;border:0;background:none;color:var(--md-sys-color-on-surface-variant);
  display:flex;flex-direction:column;align-items:center;gap:4px;padding:0;cursor:pointer;font:inherit;
  position:relative;
}
.navitem .pill{
  width:56px;height:32px;border-radius:var(--md-shape-l);display:grid;place-items:center;
  transition:background-color var(--dur-m) var(--ease-std),color var(--dur-m) var(--ease-std);
  position:relative;overflow:hidden;
}
.navitem .pill::after{
  content:"";position:absolute;inset:0;background:currentColor;opacity:0;
  transition:opacity var(--dur-s) var(--ease-std);
}
.navitem:focus-visible .pill::after{opacity:var(--md-state-press)}
.navitem:hover .pill::after{opacity:var(--md-state-hover)}
.navitem:active .pill::after{opacity:var(--md-state-press)}
.navitem[aria-current=page] .pill{background:var(--md-sys-color-secondary-container);color:var(--md-sys-color-on-secondary-container)}
.navitem[aria-current=page]{color:var(--md-sys-color-on-surface)}
.navitem .rl{font-size:12px;font-weight:500;line-height:16px;white-space:nowrap}
.railfoot{
  margin-top:auto;padding-top:10px;width:72px;display:flex;flex-direction:column;align-items:center;
  border-top:1px solid var(--md-sys-color-outline-variant);
}
.railfoot .rl{font-size:10.5px;letter-spacing:0}
.themestate{font-size:10px;line-height:14px;color:var(--md-sys-color-on-surface-variant);white-space:nowrap}

main{flex:1;min-width:0;padding:8px 24px 96px}
.wrap{max-width:1080px;margin:0 auto}
#pane.enter{animation:fadeUp var(--dur-m) var(--ease-emph-out) both}
.head{display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap;margin:16px 0 4px}
.head h2{margin:0}
.head .spacer{flex:1}
.sub{margin:0 0 20px;color:var(--md-sys-color-on-surface-variant)}

/* ---------- 卡片 ---------- */
.card{
  background:var(--md-sys-color-surface-container-low);
  border-radius:var(--md-shape-l);padding:20px;margin-bottom:16px;
  transition:background-color var(--dur-m) var(--ease-std),box-shadow var(--dur-m) var(--ease-std);
}
.card.outlined{background:var(--md-sys-color-surface);border:1px solid var(--md-sys-color-outline-variant)}
.card.elev{background:var(--md-sys-color-surface-container-lowest);box-shadow:var(--md-elev-1)}
.card.elev:hover{box-shadow:var(--md-elev-2)}
.card h3{margin:0 0 4px}
.grid{display:grid;gap:16px}
.grid.two{grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}
.grid.three{grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
.stat{
  background:var(--md-sys-color-surface-container);border-radius:var(--md-shape-l);padding:16px 20px;
  animation:popIn var(--dur-m) var(--ease-emph-out) both;
  transition:background-color var(--dur-m) var(--ease-std);
}
.stat .n{font-size:30px;line-height:38px;font-weight:400;color:var(--md-sys-color-primary);font-variant-numeric:tabular-nums}

/* ---------- 按钮 ---------- */
button.btn{
  font:inherit;font-weight:500;letter-spacing:.1px;cursor:pointer;border:0;
  min-height:40px;padding:0 24px;border-radius:var(--md-shape-full);display:inline-flex;align-items:center;justify-content:center;gap:8px;
  background:var(--md-sys-color-primary);color:var(--md-sys-color-on-primary);
  position:relative;overflow:hidden;
  transition:box-shadow var(--dur-m) var(--ease-std),transform var(--dur-s) var(--ease-std),background-color var(--dur-m) var(--ease-std);
}
button.btn::after,button.icon::after,a.btn::after{
  content:"";position:absolute;inset:0;background:currentColor;opacity:0;pointer-events:none;
  transition:opacity var(--dur-s) var(--ease-std);
}
button.btn:focus-visible::after,button.icon:focus-visible::after,a.btn:focus-visible::after{opacity:var(--md-state-press)}
button.btn:not(:disabled):hover::after,button.icon:not(:disabled):hover::after,a.btn:hover::after{opacity:var(--md-state-hover)}
button.btn:not(:disabled):active::after,button.icon:not(:disabled):active::after,a.btn:active::after{opacity:var(--md-state-press)}
button.btn:hover{box-shadow:var(--md-elev-1)}
button.btn:active{transform:scale(.97)}
button.btn:disabled{opacity:.38;cursor:not-allowed;box-shadow:none;transform:none}
button.btn:disabled::after{opacity:0}
button.btn.tonal{background:var(--md-sys-color-secondary-container);color:var(--md-sys-color-on-secondary-container)}
button.btn.outlined{background:transparent;color:var(--md-sys-color-primary);border:1px solid var(--md-sys-color-outline)}
button.btn.text{background:transparent;color:var(--md-sys-color-primary);padding:0 12px}
button.btn.danger{background:var(--md-sys-color-error-container);color:var(--md-sys-color-on-error-container)}
button.btn.small{min-height:32px;height:32px;padding:0 16px;font-size:13px;border-radius:var(--md-shape-full)}
button.btn.icononly{padding:0;width:40px;min-width:40px}
a.btn{
  font:inherit;font-weight:500;text-decoration:none;min-height:40px;padding:0 24px;border-radius:var(--md-shape-full);
  display:inline-flex;align-items:center;justify-content:center;gap:8px;position:relative;overflow:hidden;
  background:var(--md-sys-color-primary);color:var(--md-sys-color-on-primary);
}
button.icon{
  border:0;background:transparent;color:var(--md-sys-color-on-surface-variant);cursor:pointer;
  width:40px;height:40px;min-width:40px;border-radius:var(--md-shape-full);display:grid;place-items:center;
  position:relative;overflow:hidden;
  transition:background-color var(--dur-m) var(--ease-std),transform var(--dur-s) var(--ease-std),color var(--dur-m) var(--ease-std);
}
button.icon:active{transform:scale(.92)}
button.icon:disabled{opacity:.38;cursor:not-allowed;transform:none}
button.icon:disabled::after{opacity:0}
button.icon.spinning svg{animation:spin 900ms linear infinite;transform-origin:50% 50%}

/* ---------- 输入 ---------- */
.field{position:relative;margin:0 0 20px}
.field>label{
  display:block;font-size:12px;line-height:16px;font-weight:500;letter-spacing:.4px;
  color:var(--md-sys-color-on-surface-variant);margin-bottom:6px;
}
.field input,.field select,.field textarea{
  width:100%;font:inherit;color:var(--md-sys-color-on-surface);
  background:var(--md-sys-color-surface-container-highest);
  border:0;border-bottom:1px solid var(--md-sys-color-on-surface-variant);
  border-radius:var(--md-shape-xs) var(--md-shape-xs) 0 0;padding:12px 16px;min-height:48px;
  transition:border-color var(--dur-s) var(--ease-std),background-color var(--dur-m) var(--ease-std);
}
.field textarea{min-height:96px;resize:vertical;font-family:"Roboto Mono",ui-monospace,monospace;font-size:13px}
.field input:focus,.field select:focus,.field textarea:focus{
  outline:none;border-bottom:2px solid var(--md-sys-color-primary);padding-bottom:11px;
}
.hint{font-size:12px;line-height:16px;color:var(--md-sys-color-on-surface-variant);margin-top:4px}
/* 全圆角输入框：圆弧半径与 40px 高的按钮保持一致（药丸形） */
.field.round input{
  border:1px solid var(--md-sys-color-outline);
  border-radius:var(--md-shape-full);
  background:var(--md-sys-color-surface-container-highest);
  padding:12px 20px;
}
.field.round input:focus{
  border:2px solid var(--md-sys-color-primary);
  border-radius:var(--md-shape-full);
  padding:11px 19px;
}

/* ---------- 开关 ---------- */
.switch{display:flex;align-items:center;gap:12px;padding:8px 0;cursor:pointer}
.switch input{position:absolute;opacity:0;width:0;height:0}
.switch .track{
  width:52px;height:32px;border-radius:var(--md-shape-l);flex:0 0 52px;position:relative;
  background:var(--md-sys-color-surface-container-highest);
  border:2px solid var(--md-sys-color-outline);
  transition:background-color var(--dur-m) var(--ease-emph),border-color var(--dur-m) var(--ease-emph);
}
.switch .track::after{
  content:"";position:absolute;top:6px;left:6px;width:16px;height:16px;border-radius:50%;
  background:var(--md-sys-color-outline);
  transition:transform var(--dur-m) var(--ease-emph),width var(--dur-m) var(--ease-emph),height var(--dur-m) var(--ease-emph),top var(--dur-m) var(--ease-emph),left var(--dur-m) var(--ease-emph),background-color var(--dur-m) var(--ease-emph);
}
.switch input:checked+.track{background:var(--md-sys-color-primary);border-color:var(--md-sys-color-primary)}
.switch input:checked+.track::after{transform:translateX(20px);width:24px;height:24px;top:2px;left:2px;background:var(--md-sys-color-on-primary)}
.switch input:focus-visible+.track{outline:3px solid var(--md-sys-color-primary);outline-offset:2px}

/* ---------- Chip ---------- */
.chip{
  display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border-radius:var(--md-shape-s);
  border:1px solid var(--md-sys-color-outline-variant);color:var(--md-sys-color-on-surface-variant);
  font-size:13px;font-weight:500;background:transparent;cursor:default;
  white-space:nowrap;flex:0 0 auto;max-width:100%;overflow:hidden;text-overflow:ellipsis;
  transition:background-color var(--dur-m) var(--ease-std),color var(--dur-m) var(--ease-std);
}
.chip.on{background:var(--md-sys-color-secondary-container);color:var(--md-sys-color-on-secondary-container);border-color:transparent}
.chip.pri{background:var(--md-sys-color-primary-container);color:var(--md-sys-color-on-primary-container);border-color:transparent}
.chip.err{background:var(--md-sys-color-error-container);color:var(--md-sys-color-on-error-container);border-color:transparent}
.chip.ok{background:var(--md-sys-color-success-container);color:var(--md-sys-color-on-success-container);border-color:transparent}
.chip.sel{cursor:pointer}
.chips{display:flex;gap:8px;flex-wrap:wrap;min-width:0}

/* ---------- 列表 ---------- */
.list{display:flex;flex-direction:column;gap:8px}
.item{
  background:var(--md-sys-color-surface-container);border-radius:var(--md-shape-m);padding:14px 16px;
  display:flex;gap:12px;align-items:center;flex-wrap:wrap;
  animation:fadeUp var(--dur-m) var(--ease-emph-out) both;
  transition:background-color var(--dur-m) var(--ease-std);
}
.list>.item:nth-child(2){animation-delay:20ms}
.list>.item:nth-child(3){animation-delay:40ms}
.list>.item:nth-child(n+4){animation-delay:60ms}
.item .grow{flex:1 1 240px;min-width:0}
.item .acts{display:flex;gap:4px;align-items:center;margin-left:auto;flex:0 0 auto;flex-wrap:wrap;justify-content:flex-end}
.item .ellipsis{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ordinal{
  width:32px;height:32px;flex:0 0 32px;border-radius:var(--md-shape-s);display:grid;place-items:center;
  background:var(--md-sys-color-primary);color:var(--md-sys-color-on-primary);font-weight:500;font-size:13px;
}
.ordinal.off{background:var(--md-sys-color-surface-container-highest);color:var(--md-sys-color-on-surface-variant)}
.empty{
  border:1px dashed var(--md-sys-color-outline-variant);border-radius:var(--md-shape-l);padding:32px 20px;text-align:center;
  color:var(--md-sys-color-on-surface-variant);animation:fadeIn var(--dur-m) var(--ease-std) both;
}

/* 模型链：识别信息与主要动作常驻，细节使用原生 disclosure。 */
.model-title{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px}
.model-title>.title-s{min-width:0;overflow-wrap:anywhere}
.model-state{white-space:nowrap}
.model-context{margin-top:6px;font-variant-numeric:tabular-nums}
.model-details{margin-top:6px}
.model-details summary,.field-help summary{cursor:pointer;color:var(--md-sys-color-primary);width:fit-content;padding:6px 0}
.model-facts{margin:6px 0 10px}
.model-facts>div{display:flex;gap:10px;margin-top:4px}
.model-facts dt{flex:0 0 48px;color:var(--md-sys-color-on-surface-variant)}
.model-facts dd{margin:0;min-width:0;overflow-wrap:anywhere}
.model-primary,.model-secondary{display:flex;gap:4px;align-items:center;flex-wrap:wrap}
.field-help{margin-top:6px}
.field-help p{margin:4px 0 0}
.field-error{margin-top:6px;font-size:12px;color:var(--md-sys-color-error)}
.field-error[hidden]{display:none}
.field input[aria-invalid=true]{border-color:var(--md-sys-color-error)}
@media(max-width:600px){
  .list>.model-item .grow{flex:1 1 calc(100% - 44px)}
  .model-details summary,.field-help summary{min-height:44px;display:list-item;padding:12px 0}
  .model-item .model-acts{justify-content:space-between;gap:6px}
}

/* ---------- 表格 ---------- */
.tablewrap{overflow-x:auto;-webkit-overflow-scrolling:touch;border-radius:var(--md-shape-m);background:var(--md-sys-color-surface-container)}
table.md{width:100%;border-collapse:collapse;font-size:13px;min-width:420px}
table.md th{
  text-align:left;font-weight:500;font-size:12px;letter-spacing:.4px;white-space:nowrap;
  color:var(--md-sys-color-on-surface-variant);padding:12px 14px;
  border-bottom:1px solid var(--md-sys-color-outline-variant);
}
table.md td{padding:12px 14px;border-bottom:1px solid var(--md-sys-color-outline-variant);white-space:nowrap}
table.md tbody tr:last-child td{border-bottom:0}
table.md th.r,table.md td.r{text-align:right;font-variant-numeric:tabular-nums}
table.md tfoot td{font-weight:500;border-top:1px solid var(--md-sys-color-outline);border-bottom:0}

/* ---------- 对话框 ---------- */
dialog.adminDialog{
  border:0;border-radius:var(--md-shape-xl);padding:24px;max-width:min(560px,calc(100vw - 32px));width:100%;
  max-height:calc(100vh - 48px);max-height:calc(100dvh - 48px);overflow:hidden;
  background:var(--md-sys-color-surface-container-high);color:var(--md-sys-color-on-surface);
  box-shadow:var(--md-elev-3);
}
dialog.adminDialog[open]{display:flex;flex-direction:column;animation:dlgIn var(--dur-m) var(--ease-emph-out) both}
dialog.adminDialog::backdrop{background:var(--md-sys-color-scrim);animation:fadeIn var(--dur-s) var(--ease-std) both}
.dlgHead{display:flex;align-items:flex-start;gap:12px;margin-bottom:16px;flex-shrink:0}
.dlgHead h3{flex:1;min-width:0;padding-top:6px;margin:0}
.dlgHead .icon{margin:-4px -8px 0 0}
.dlgBody{min-height:0;overflow:auto;overscroll-behavior:contain;padding:4px;margin:-4px;scrollbar-gutter:stable}
.dlgBody>p:first-child{margin-top:0}
.dlgStatus{flex-shrink:0;font-size:13px;line-height:20px;color:var(--md-sys-color-on-surface-variant);margin-top:16px}
.dlgStatus:empty{display:none}
.dlgStatus.error{color:var(--md-sys-color-on-error-container);background:var(--md-sys-color-error-container);padding:10px 12px;border-radius:var(--md-shape-s)}
dialog.adminDialog .actions{display:flex;justify-content:flex-end;gap:8px;margin-top:24px;flex-shrink:0;flex-wrap:wrap}
.scroll{max-height:46vh;overflow:auto;margin:8px -4px;padding:0 4px}

/* ---------- 提示条 ---------- */
/* 之前用 translateY(120%) 藏，元素本身有 padding，算下来底部还会露出十几像素的色块。
   现在改成 opacity + visibility 双保险，并且内容为空时直接不参与布局。 */
#snack{
  position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom,0px));
  transform:translate(-50%,16px);
  opacity:0;visibility:hidden;pointer-events:none;display:flex;align-items:center;gap:12px;
  background:var(--md-sys-color-inverse-surface);color:var(--md-sys-color-inverse-on-surface);
  padding:14px 16px;border-radius:var(--md-shape-s);box-shadow:var(--md-elev-3);z-index:99;
  max-width:min(560px,calc(100vw - 32px));
  transition:opacity var(--dur-m) var(--ease-std),transform var(--dur-m) var(--ease-emph-out),visibility var(--dur-m) var(--ease-std);
}
#snack.on{opacity:1;visibility:visible;transform:translate(-50%,0);pointer-events:auto}
#snack .snackMessage{flex:1;min-width:0}
#snack .icon{color:var(--md-sys-color-inverse-primary);margin:-6px -4px -6px 0}
#snack:empty{display:none}
.banner{
  background:var(--md-sys-color-error-container);color:var(--md-sys-color-on-error-container);
  border-radius:var(--md-shape-m);padding:14px 16px;margin-bottom:16px;
  animation:fadeUp var(--dur-m) var(--ease-emph-out) both;
}
.banner.info{background:var(--md-sys-color-tertiary-container);color:var(--md-sys-color-on-tertiary-container)}

/* ---------- 登录 ---------- */
.login{min-height:100vh;display:grid;place-items:center;padding:24px}
.login .card{
  width:min(400px,100%);text-align:center;background:var(--md-sys-color-surface-container-low);
  animation:fadeUp var(--dur-l) var(--ease-emph-out) both;
}
.login .logo{margin-bottom:8px;display:flex;justify-content:center;color:var(--md-sys-color-primary)}
.login .logo svg{width:40px;height:40px}
.login .field{text-align:left}

/* ---------- 代码块 ---------- */
pre.code{
  background:var(--md-sys-color-surface-container-highest);border-radius:var(--md-shape-m);padding:14px 16px;
  overflow:auto;font-size:12.5px;line-height:1.6;margin:0;
  font-family:"Roboto Mono",ui-monospace,monospace;
}
.keyout{
  background:var(--md-sys-color-primary-container);color:var(--md-sys-color-on-primary-container);
  border-radius:var(--md-shape-m);padding:14px 16px;word-break:break-all;font-family:"Roboto Mono",ui-monospace,monospace;font-size:13px;
}

/* ---------- <=840px：左栏收进模态抽屉，汉堡按钮重新显示 ---------- */
@media(max-width:840px){
  button.icon.menubtn{display:grid}
  body.nav-open .scrim{opacity:1;visibility:visible}
  .rail{
    position:fixed;left:0;top:0;bottom:0;z-index:40;
    width:min(300px,84vw);flex-basis:auto;
    /* 还原桌面端的 sticky 高度锁：固定抽屉靠 top/bottom 拉满，height 不还原会截短抽屉 */
    height:auto;align-self:auto;
    padding:12px;gap:2px;align-items:stretch;
    background:var(--md-sys-color-surface-container-low);
    border-radius:0 var(--md-shape-l) var(--md-shape-l) 0;box-shadow:var(--md-elev-3);
    overflow-y:auto;overscroll-behavior:contain;
    transform:translateX(-104%);
    transition:transform var(--dur-l) var(--ease-emph);
  }
  body.nav-open .rail{transform:none}
  .drawerhead{
    display:flex;align-items:center;gap:8px;padding:4px 4px 12px 12px;
    color:var(--md-sys-color-on-surface-variant);
  }
  .drawerhead .t{flex:1;font-size:14px;font-weight:500;letter-spacing:.5px}
  .navitem{
    flex-direction:row;width:100%;height:56px;min-height:56px;border-radius:var(--md-shape-xl);
    padding:0 16px;gap:12px;justify-content:flex-start;
    transition:background-color var(--dur-m) var(--ease-std),color var(--dur-m) var(--ease-std);
  }
  .navitem::after{
    content:"";position:absolute;inset:0;border-radius:var(--md-shape-xl);background:currentColor;opacity:0;
    transition:opacity var(--dur-s) var(--ease-std);pointer-events:none;
  }
  .navitem:focus-visible::after{opacity:var(--md-state-press)}
  .navitem:hover::after{opacity:var(--md-state-hover)}
  .navitem:active::after{opacity:var(--md-state-press)}
  .navitem .pill{width:auto;height:auto;background:none!important;border-radius:0}
  .navitem .pill::after{display:none}
  .navitem[aria-current=page]{background:var(--md-sys-color-secondary-container);color:var(--md-sys-color-on-secondary-container)}
  .navitem .rl{font-size:14px;line-height:20px}
  .railfoot{width:100%;margin-top:auto;padding-top:8px;align-items:stretch}
  .railfoot .navitem{justify-content:flex-start}
  .railfoot .rl{font-size:14px}
  .themestate{font-size:12px;margin-left:auto}
  main{padding:8px 16px 96px}
}

/* ---------- <=600px：紧凑布局，基准 375px ---------- */
@media(max-width:600px){
  main{padding:4px 12px 88px}
  .topbar{padding:0 4px;gap:2px;height:60px}
  .topbar .brand{font-size:17px;gap:6px}
  .card{padding:16px}
  .head{flex-direction:column;align-items:stretch;gap:10px;margin:12px 0 4px}
  .head .spacer{display:none}
  .head>.btn{width:100%}
  .headline-s{font-size:22px;line-height:28px}
  .sub{margin-bottom:16px}
  /* 列表项：正文整行，操作按钮另起一行靠右，避免互相挤压把文字压成竖排 */
  .item{align-items:flex-start;padding:14px;gap:10px}
  .item .grow{flex:1 1 100%}
  .item .acts{
    width:100%;margin-left:0;justify-content:flex-end;
    padding-top:10px;border-top:1px solid var(--md-sys-color-outline-variant);
  }
  .item .acts .btn.small{flex:0 0 auto}
  .chip{height:28px;font-size:12px;padding:0 10px}
  .chips{gap:6px}
  .stat{padding:14px 16px}
  .stat .n{font-size:26px;line-height:34px}
  button.btn{padding:0 18px}
  button.btn.small{padding:0 14px}
  dialog.adminDialog{
    border-radius:var(--md-shape-xl);padding:20px 16px;
    max-width:calc(100vw - 24px);max-height:calc(100vh - 32px);max-height:calc(100dvh - 32px);
  }
  dialog.adminDialog .actions{margin-top:20px}
  dialog.adminDialog .actions .btn{flex:1 1 auto}
  .scroll{max-height:52vh}
  .login{padding:16px}
  .login .card{padding:24px 20px}
  pre.code{font-size:12px;padding:12px}
  .field{margin-bottom:16px}
  #snack{left:12px;right:12px;transform:translateY(16px);max-width:none}
  #snack.on{transform:translateY(0)}
  table.md .hide-sm{display:none}
  table.md th,table.md td{padding:10px}
}
@media(max-width:400px){
  .logouttext{display:none}
  button.btn.logout{width:40px;min-width:40px;padding:0}
}
/* 紧凑屏幕和触控设备保留可操作的点击区域。 */
@media(max-width:600px),(pointer:coarse){
  button.icon{width:44px;height:44px;min-width:44px;flex-shrink:0}
  button.btn,button.btn.small,a.btn,a.btn.small{min-height:44px}
  button.btn.small,a.btn.small{height:auto}
  button.btn.logout,button.btn.icononly{width:44px;min-width:44px}
}
`;
