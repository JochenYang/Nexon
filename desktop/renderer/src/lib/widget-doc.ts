export const MIN_WIDGET_FRAME_HEIGHT = 120;
export const MAX_WIDGET_FRAME_HEIGHT = 620;

/**
 * Builds the complete sandboxed `srcDoc` for an inline `render_widget` iframe.
 * Enforces an offline CSP (`default-src 'none'`), injects semantic CSS variables,
 * exposes `window.nexonWidget.send(text)` and automatically tracks content height.
 */
export function buildWidgetSrcDoc(
  rawHtml: string,
  channel: string,
  themeVars: Record<string, string>,
  dark: boolean,
): string {
  const varCss = Object.entries(themeVars)
    .map(([k, v]) => `${k}:${v};`)
    .join("");
  const bootstrapHead = [
    `<meta charset="utf-8" />`,
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;" />`,
    `<style>`,
    `:root{${varCss}color-scheme:${dark ? "dark" : "light"};}`,
    `*,*::before,*::after{box-sizing:border-box;}`,
    `html,body{margin:0;padding:0;background:transparent;color:var(--foreground,#23262d);font-family:system-ui,-apple-system,"Segoe UI",sans-serif;font-size:14px;line-height:1.5;}`,
    `body{padding:14px;overflow-x:hidden;}`,
    `button,input,select,textarea{font:inherit;color:inherit;}`,
    `</style>`,
    `<script>`,
    `(function(){`,
    `var CH=${JSON.stringify(channel)};`,
    `function applyVars(payload){if(!payload||typeof payload!=="object")return;var r=document.documentElement;if(typeof payload.dark==="boolean"){r.classList.toggle("dark",payload.dark);r.style.colorScheme=payload.dark?"dark":"light";}if(payload.vars&&typeof payload.vars==="object"){Object.keys(payload.vars).forEach(function(k){r.style.setProperty(k,String(payload.vars[k]));});}}`,
    `window.nexonWidget={send:function(text){if(typeof text!=="string"||!text.trim())return;parent.postMessage({type:"nexon-widget-send",channel:CH,text:text.slice(0,4000)},"*");}};`,
    `function reportHeight(){try{var h=Math.max(document.body?document.body.scrollHeight:0,document.documentElement?document.documentElement.scrollHeight:0);if(h>0)parent.postMessage({type:"nexon-widget-height",channel:CH,height:h},"*");}catch(_){}}`,
    `window.addEventListener("message",function(ev){if(!ev||!ev.data||ev.data.type!=="nexon-widget-theme")return;applyVars(ev.data);});`,
    `window.addEventListener("DOMContentLoaded",function(){reportHeight();if(typeof ResizeObserver!=="undefined"&&document.body){new ResizeObserver(reportHeight).observe(document.body);}});`,
    `window.addEventListener("load",reportHeight);`,
    `setTimeout(reportHeight,40);`,
    `})();`,
    `</script>`,
  ].join("");

  const trimmed = rawHtml.trim();
  if (/<head[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<head([^>]*)>/i, `<head$1>${bootstrapHead}`);
  }
  if (/<html[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<html([^>]*)>/i, `<html$1><head>${bootstrapHead}</head>`);
  }
  return `<!DOCTYPE html><html${dark ? ' class="dark"' : ""}><head>${bootstrapHead}</head><body>${trimmed}</body></html>`;
}
