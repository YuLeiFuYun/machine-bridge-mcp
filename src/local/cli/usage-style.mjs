export const dashboardStyle = `
:root{
  color-scheme:light dark;
  --bg:#fff;--paper:#f5f7fb;--ink:#142139;--muted:#536079;--rule:#dfe5ef;--rim:#cbd4e3;--wash:#f0f4fa;
  --active:#214fd1;--selected:#eef3ff;--warning:#975307;
  --a:#3563dc;--b:#179687;--c:#e29433;--d:#945ec9;--e:#d45370;--f:#808895;
  --mono:ui-monospace,"SFMono-Regular",Consolas,monospace;
}
@media(prefers-color-scheme:dark){
  :root{
    --bg:#151c29;--paper:#0d131f;--ink:#f3f6fb;--muted:#afbdd3;--rule:#2d394d;--rim:#43546f;--wash:#202c41;
    --active:#a0bcff;--selected:#253453;--warning:#f6bd7e;
    --a:#709afa;--b:#41c0ae;--c:#efb65d;--d:#b289ee;--e:#ec7f97;--f:#949dab;
  }
}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:14px/1.45 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{max-width:1440px;margin:auto;padding:clamp(16px,2.6vw,40px) clamp(16px,3.75vw,54px)}
header,.tools,.actions,.selectors,#window,.heading,footer,#custom:not([hidden]){display:flex;gap:10px;align-items:center}
header,.tools,footer{justify-content:space-between}
header{margin-bottom:18px;gap:20px}.range{margin-left:auto}#lang{font-size:12px}
.brand,.range,.heading span,.note,footer,dt,.delta,caption,small{font-size:12.5px;color:var(--muted)}
.brand{display:inline-flex;align-items:center;gap:7px;font-weight:640;letter-spacing:.02em}
.brand::before{content:"";width:3px;height:8px;margin:0 10px 0 1px;border-radius:1px;background:var(--b);box-shadow:5px -4px var(--a),5px 0 var(--a),10px -2px var(--d)}
.range strong{font-variant-numeric:tabular-nums}
h1,h2,p,dl,dd{margin:0}
h1{font-size:clamp(22px,2vw,28px);line-height:1.2;letter-spacing:-.04em;margin-top:3px}
h2{font-size:16px;letter-spacing:-.025em;font-weight:630}
.range{text-align:right}
.range strong{display:block;font-weight:550;color:var(--ink);margin-bottom:2px}
button,select{background:var(--bg);border:1px solid var(--rim);border-radius:6px;color:inherit;font:inherit;font-size:13px;cursor:pointer;min-width:0;padding:0 11px;min-height:34px}
button:disabled{cursor:default;opacity:.48}
button:not(:disabled):hover,select:hover{background:var(--wash)}
button[aria-pressed=true],button[aria-pressed=true]:hover{background:var(--selected);color:var(--active)}
:focus-visible{outline:2px solid var(--active);outline-offset:2px}
#window{gap:0;border:1px solid var(--rim);border-radius:6px;overflow:hidden}
#window button{border:none;min-height:32px;border-radius:0;font-weight:550}
#window button+button{border-left:1px solid var(--rule)}
#window :focus-visible,.period:focus-visible,#ranking :focus-visible,th :focus-visible{outline-offset:-2px}
.tools{flex-wrap:wrap}
.selectors{flex:1;min-width:min(100%,410px)}
select{max-width:220px}
#custom{margin-top:12px;flex-wrap:wrap}
#custom label{max-width:100%;color:var(--muted);font-size:13px}
#custom select{max-width:100%;color:var(--ink)}
.notice{font-size:13px;color:var(--warning);margin-bottom:12px}
.empty{padding:32px 0;border-top:1px solid var(--rule);line-height:1.8}
.empty p{margin-top:10px}
.empty code{display:block;width:fit-content;max-width:100%;user-select:all;background:var(--wash);padding:10px 14px;margin:14px 0;font:14px/1.6 var(--mono)}
.overview,.analysis,.details{background:var(--bg);border:1px solid var(--rule);border-radius:14px;box-shadow:0 2px 4px #15274c05}
.overview{padding:19px 24px 13px;margin:16px 0}
.analysis,.details{padding:22px 24px}
.overview:has(.clear){border-color:var(--a)}
button:focus-visible{position:relative;z-index:1}
.metrics{display:grid;align-items:center;grid-template-columns:minmax(0,1.55fr) minmax(380px,1fr);gap:22px}
.headline{display:flex;gap:0 14px;flex-wrap:wrap;align-items:baseline}
.headline>span:first-child{width:100%;color:var(--muted);font-size:13px;font-weight:560}
.headline .value{font:640 clamp(28px,2.9vw,42px)/1.34 var(--mono);letter-spacing:-.055em;white-space:nowrap}
.delta{font-size:12px;max-width:32ch}
.compared{color:var(--active);font-weight:600;background:var(--selected);border-radius:5px;padding:2px 6px}
.clear{min-height:28px;color:var(--active)}
.facts{display:flex;flex-wrap:wrap;gap:5px 16px;font-size:12.5px;color:var(--muted);margin-top:5px}
.facts span{display:inline-flex;gap:6px;align-items:baseline}
.facts b,.highlights b{font:580 13px var(--mono);color:var(--ink);white-space:nowrap}
.highlights{border-left:1px solid var(--rule);padding-left:22px}
.highlights button{display:grid;grid-template-columns:6.6em minmax(0,1fr) auto 4em;align-items:center;gap:9px;width:100%;text-align:left;border:0;border-radius:4px;padding:8px}
.highlights button>span,.highlights small{font-size:12px;color:var(--muted)}
.highlights strong{font-weight:590;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.highlights .dot,.name .dot{display:inline-block;margin-right:7px}
.highlights small{text-align:right}
.provenance{font-size:12px;margin-top:9px;color:var(--muted)}
.provenance summary{width:fit-content;line-height:1.8}
.provenance[open]{background:var(--wash);padding:8px 12px;border-radius:8px}
.provenance[open] summary{font-weight:600;color:var(--ink)}
.provenance p{margin:6px 0}
.provenance button{margin:4px 6px 0 0}
.warning{color:var(--warning)}
.analysis{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(380px,1fr);margin-bottom:20px}
.heading{gap:9px;flex-wrap:wrap}
.heading h2{margin-right:auto}
.heading button{font-size:12px;min-height:28px}
.timeline{padding-right:clamp(16px,2.3vw,36px);min-width:0}
#time-chart{padding:26px 15px 0 52px;font:11px/1.3 var(--mono);color:var(--muted)}
.plot{position:relative;height:clamp(170px,15vw,228px)}
.rule{position:absolute;height:0;width:100%;border-top:1px dashed var(--rule);pointer-events:none}
.rule:first-child{border-color:var(--rim);border-top-style:solid}
.rule span{position:absolute;right:calc(100% + 9px);width:max-content;white-space:nowrap;transform:translateY(-50%)}
.columns{display:flex;height:100%;position:relative}
.period{display:flex;align-items:end;justify-content:center;flex:1;min-width:0;height:100%;border:none;padding:0;background:none;border-radius:0}
.period:not(:disabled):hover,.period:focus-visible,.period.current{background:var(--selected)}
.period[aria-pressed=true]{box-shadow:inset 0 -3px var(--active)}
.columns:has([aria-pressed=true]) button[aria-pressed=false]:not(:hover){opacity:.38}
.period[aria-disabled=true]{cursor:default}
.bar{display:flex;flex-direction:column-reverse;width:min(68%,46px);height:100%;text-align:center;align-self:end}
.bar i,.dot,.spark i{background:var(--swatch);display:block}
.bar i:last-child{border-radius:4px 4px 0 0}
.period.current .bar{filter:saturate(1.15)}
.highlights button:focus-visible,.highlights button:hover{background:var(--selected)}
.bar .unknown{align-self:center;white-space:nowrap;font:600 12px var(--mono);letter-spacing:-1px;padding-bottom:4px;color:var(--muted)}
.s0{--swatch:var(--a)}.s1{--swatch:var(--b)}.s2{--swatch:var(--c)}.s3{--swatch:var(--d)}.s4{--swatch:var(--e)}.s5{--swatch:var(--f)}
.axis{height:22px;margin-top:10px;position:relative}
.axis span{position:absolute;transform:translateX(-50%);white-space:nowrap}
.axis span:first-child:not(:only-child){transform:translateX(-22%)}
.axis span:last-child:not(:only-child){transform:translateX(-88%)}
.rank-head span:last-child{white-space:normal;line-height:1.15}
.narrow{display:none}
#legend{display:flex;flex-wrap:wrap;gap:2px 10px;margin-top:5px}
#legend button,.other{max-width:100%;display:flex;align-items:center;padding:2px 4px;border:none;min-height:27px;font-size:12px;text-align:left}
.name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.other{gap:7px}
.dot{width:9px;height:9px;border-radius:2px;flex:none}
#chart-inspect{display:flex;gap:4px 12px;align-items:baseline;flex-wrap:wrap;color:var(--muted);margin-top:6px;font-size:12px}
#chart-inspect b{font:600 13px var(--mono);color:var(--ink)}
#ranking{border-left:1px solid var(--rule);padding-left:clamp(14px,1.75vw,25px);min-width:0}
.rank-head,.ranked button{display:grid;grid-template-columns:minmax(0,1fr) 9.2ch 9.2ch;align-items:center;gap:4px 12px;width:100%;font:13px var(--mono);text-align:right}
.rank-head{margin-top:10px;padding:5px 4px 9px;color:var(--muted)}
.rank-head span{font:12px system-ui,sans-serif;white-space:nowrap}
.rank-head span:first-child{text-align:left}
.rank-head span:last-child{font-weight:600;color:var(--active)}
.ranked button{border:0;border-top:1px solid var(--rule);border-radius:0;padding:9px 4px}
.ranked .name{font:560 13px system-ui,sans-serif;text-align:left}
.ranked small{font:12px var(--mono)}
.ranked strong{font-weight:540}
.ranked b{color:var(--active)}
.spark{height:19px;display:flex;gap:2px;align-items:flex-end;max-width:152px}
.spark i{flex:1;max-width:13px;min-height:1px;opacity:.78;border-radius:1px}
.spark .current{opacity:1;outline:1px solid var(--ink);outline-offset:1px}
.spark .absent{background:none}
.spark .zero{background:var(--muted)}
.single .period.current{background:none}
.single .plot{height:145px}
.single .spark{grid-column:1/-1;max-width:none;height:4px;background:var(--rule);margin:4px 0}
.single .spark i{flex:none;max-width:none;height:100%;outline:none}
.details{padding-bottom:8px}
td:first-child>small{color:var(--active);white-space:normal;max-width:30ch}
td details small{white-space:normal;max-width:36ch}
#coverage{line-height:1.4}
.scroll{overflow:auto}
table{border-collapse:collapse;width:100%;text-align:right;font:12.5px var(--mono)}
caption{text-align:left;padding:8px 0 14px;font-family:system-ui,sans-serif}
th,td{padding:10px 9px;white-space:nowrap;border-bottom:1px solid var(--rule)}
th{background:var(--wash);padding-block:0;font-family:system-ui,sans-serif;color:var(--muted)}
th button{font-size:12px;border:none;min-height:36px;padding:0;background:none}
th:nth-child(-n+3),td:nth-child(-n+3){text-align:left;font:12.5px system-ui,sans-serif}
td:nth-child(2){min-width:140px;max-width:230px;white-space:normal}
td .dot{display:inline-block;margin-right:7px}
td:nth-child(4){font-weight:670}
td small{display:block;font-size:11.5px}
summary{cursor:pointer}
tbody tr:hover{background:var(--wash)}
.note{margin-top:9px}
footer{border-top:1px solid var(--rule);padding-top:14px;margin-top:24px;flex-wrap:wrap}
@media(max-width:1060px){
  .analysis{grid-template-columns:minmax(0,1fr);gap:18px}.timeline{padding:0}
  #ranking{border:none;padding:0}
  .rank-head,.ranked button{grid-template-columns:minmax(0,1fr) minmax(10ch,22%) minmax(10ch,22%)}
  .spark{max-width:210px}
}
@media(max-width:850px){
  .metrics{grid-template-columns:1fr;gap:9px}
  .highlights{border:none;padding:0}.highlights button{padding:5px 0}
}
@media(max-width:700px){
  header{gap:6px 12px;flex-wrap:wrap;margin-bottom:12px}
  header>div:first-child{flex:1;min-width:0}
  #lang{padding:0 6px}
  .range{width:100%;order:1;text-align:left}.range strong{display:inline-block;margin-right:8px}#coverage{display:inline-block}
  .selectors,.actions{display:flex;gap:6px;min-width:0;width:100%;flex:auto}
  .tools{gap:7px}
  .selectors select{flex:1;padding:0 5px;max-width:none;font-size:12px}
  .selectors select:last-child{flex:.7}
  .actions button{padding:0 8px;font-size:12px}
  #window{flex:1}#window button{flex:1;padding:0 3px}
  .overview,.analysis,.details{border-radius:10px;padding:12px 10px;margin:12px -6px}
  .overview{padding-block:9px}
  .headline{gap:0 9px}
  .headline>span:first-child{width:auto;order:1;font-size:12px}
  .headline .delta,.clear{order:2}
  .headline .delta{max-width:100%}
  .facts{font-size:12px;gap:4px 10px;margin:0}
  .facts b,.highlights b{font-size:12px}
  .highlights button{gap:7px;grid-template-columns:6em minmax(0,1fr) auto 3.7em;min-height:30px;padding:3px 0;font-size:12px}
  .provenance{margin-top:5px}
  .plot{height:148px}
  #time-chart{padding:18px 10px 0 46px;font-size:10px}
  .wide{display:none}.narrow{display:block}
  .rank-head,.ranked button{grid-template-columns:minmax(0,1fr) 9.2ch 9.2ch;font-size:12px;column-gap:8px}
  .rank-head{margin-top:4px}
  #legend{gap:0 6px;margin:0}
  .details .heading{gap:5px}.details h2{width:100%}
  table,caption,thead,tbody{display:block}
  thead tr{display:flex;overflow:auto;background:var(--wash)}
  tbody tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px 14px;padding:13px 0;border-bottom:1px solid var(--rule)}
  td,td:nth-child(2){display:block;white-space:normal;padding:0;border:0;min-width:0;max-width:none}
  td:nth-child(-n+3),td:last-child{grid-column:1/-1}
  td:nth-child(3){color:var(--muted)}td:nth-child(3) small{display:inline;padding-left:6px}
  td:nth-child(n+4){text-align:left;overflow-wrap:anywhere}td:nth-child(n+4)::before{content:attr(data-label);display:block;color:var(--muted);font:12px system-ui,sans-serif}
  td details small{overflow-wrap:anywhere}
}
@media(forced-colors:active){.dot,.spark i,.bar i{border:1px solid CanvasText;background:Highlight;forced-color-adjust:none}}
`;
