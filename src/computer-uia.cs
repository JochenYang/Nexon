// Targeted single-window Windows UI Automation worker for Nexon's shadow desktop helper.
// Compiled on demand with the built-in .NET Framework 4.x C# compiler so no external SDK is needed.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;

namespace Nexon.ComputerUia
{
    internal static class Program
    {
        private const int DefaultMaxElements = 120;
        private const int MaxAllowedElements = 500;
        private const int DefaultMaxDepth = 14;
        private const int MaxAllowedDepth = 30;
        private const int MaxWalkedNodes = 2500;

        private static readonly AutomationProperty[] CachedProperties =
        {
            AutomationElement.ControlTypeProperty,
            AutomationElement.NameProperty,
            AutomationElement.AutomationIdProperty,
            AutomationElement.IsEnabledProperty,
            AutomationElement.IsPasswordProperty,
            AutomationElement.HasKeyboardFocusProperty,
            AutomationElement.BoundingRectangleProperty,
            AutomationElement.IsInvokePatternAvailableProperty,
            AutomationElement.IsTogglePatternAvailableProperty,
            AutomationElement.IsSelectionItemPatternAvailableProperty,
            AutomationElement.IsExpandCollapsePatternAvailableProperty,
            AutomationElement.IsValuePatternAvailableProperty,
            ValuePattern.ValueProperty,
            ValuePattern.IsReadOnlyProperty,
            TogglePattern.ToggleStateProperty,
            SelectionItemPattern.IsSelectedProperty,
            ExpandCollapsePattern.ExpandCollapseStateProperty,
        };

        private static readonly Dictionary<string, AutomationElement> Snapshot =
            new Dictionary<string, AutomationElement>(StringComparer.Ordinal);

        [MTAThread]
        private static void Main()
        {
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;
            var serializer = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };

            string line;
            while ((line = Console.ReadLine()) != null)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                Dictionary<string, object> response;
                try
                {
                    var req = serializer.Deserialize<Dictionary<string, object>>(line);
                    response = Handle(req);
                }
                catch (Exception ex)
                {
                    response = Err(ex.Message);
                }
                Console.WriteLine(serializer.Serialize(response));
            }
        }

        private static Dictionary<string, object> Err(string message)
        {
            return new Dictionary<string, object>
            {
                { "ok", false },
                { "error", message ?? "UIA operation failed" },
            };
        }

        private static int ReadInt(Dictionary<string, object> req, string key, int fallback, int min, int max)
        {
            object raw;
            if (!req.TryGetValue(key, out raw) || raw == null) return fallback;
            try
            {
                int val = Convert.ToInt32(raw, CultureInfo.InvariantCulture);
                if (val < min) return min;
                if (val > max) return max;
                return val;
            }
            catch
            {
                return fallback;
            }
        }

        private static double ReadDouble(Dictionary<string, object> req, string key, double fallback)
        {
            object raw;
            if (!req.TryGetValue(key, out raw) || raw == null) return fallback;
            try
            {
                double val = Convert.ToDouble(raw, CultureInfo.InvariantCulture);
                return !double.IsNaN(val) && !double.IsInfinity(val) && val > 0 ? val : fallback;
            }
            catch
            {
                return fallback;
            }
        }

        private static string ReadString(Dictionary<string, object> req, string key)
        {
            object raw;
            if (!req.TryGetValue(key, out raw) || raw == null) return "";
            return raw as string ?? Convert.ToString(raw, CultureInfo.InvariantCulture) ?? "";
        }

        private static Dictionary<string, object> Handle(Dictionary<string, object> req)
        {
            if (req == null) return Err("empty request");
            var op = ReadString(req, "op");
            if (op == "ping")
            {
                return new Dictionary<string, object> { { "ok", true } };
            }
            if (op == "tree")
            {
                long hwndLong = 0;
                object rawHwnd;
                if (req.TryGetValue("hwnd", out rawHwnd) && rawHwnd != null)
                {
                    hwndLong = Convert.ToInt64(rawHwnd, CultureInfo.InvariantCulture);
                }
                if (hwndLong == 0) return Err("no target window handle");
                int maxElements = ReadInt(req, "maxElements", DefaultMaxElements, 1, MaxAllowedElements);
                int maxDepth = ReadInt(req, "maxDepth", DefaultMaxDepth, 1, MaxAllowedDepth);
                double scale = ReadDouble(req, "scale", 1.0);
                return ReadTree(new IntPtr(hwndLong), maxElements, maxDepth, scale);
            }
            if (op == "invoke")
            {
                var elementId = ReadString(req, "elementId");
                var action = ReadString(req, "action");
                return InvokeElement(elementId, string.IsNullOrEmpty(action) ? "invoke" : action);
            }
            if (op == "set_value")
            {
                var elementId = ReadString(req, "elementId");
                var text = ReadString(req, "text");
                return SetElementValue(elementId, text);
            }
            return Err("unknown UIA op: " + op);
        }

        private static string RuntimeIdString(AutomationElement el)
        {
            try
            {
                var rid = el.GetRuntimeId();
                if (rid == null || rid.Length == 0) return null;
                var parts = new string[rid.Length];
                for (int i = 0; i < rid.Length; i++) parts[i] = rid[i].ToString(CultureInfo.InvariantCulture);
                return string.Join("/", parts);
            }
            catch
            {
                return null;
            }
        }

        private static string ShortControlType(ControlType ct)
        {
            if (ct == null) return "Control";
            var prog = ct.ProgrammaticName ?? "Control";
            if (prog.StartsWith("ControlType.", StringComparison.Ordinal))
            {
                return prog.Substring("ControlType.".Length);
            }
            return prog;
        }

        private static string Clip(string text, int maxLen)
        {
            if (string.IsNullOrEmpty(text)) return "";
            var clean = text.Replace("\r", " ").Replace("\n", " ").Trim();
            if (clean.Length <= maxLen) return clean;
            return clean.Substring(0, maxLen - 1) + "…";
        }

        private static Dictionary<string, object> ReadTree(IntPtr hwnd, int maxElements, int maxDepth, double scale)
        {
            var cache = new CacheRequest
            {
                AutomationElementMode = AutomationElementMode.Full,
                TreeScope = TreeScope.Element,
            };
            foreach (var prop in CachedProperties) cache.Add(prop);

            AutomationElement root;
            try
            {
                root = AutomationElement.FromHandle(hwnd).GetUpdatedCache(cache);
            }
            catch (Exception ex)
            {
                return Err("could not inspect target window: " + ex.Message);
            }

            Snapshot.Clear();
            var lines = new List<string>();
            var walker = TreeWalker.ControlViewWalker;
            int walked = 0;
            bool truncated = false;

            Walk(root, 0, 0, maxDepth, maxElements, ref walked, ref truncated, scale, cache, walker, lines);

            var result = new Dictionary<string, object>
            {
                { "ok", true },
                { "count", lines.Count },
                { "truncated", truncated },
                { "tree", string.Join("\n", lines) },
            };
            return result;
        }

        private static bool IsInteractiveType(ControlType ct)
        {
            return ct == ControlType.Button
                || ct == ControlType.Edit
                || ct == ControlType.Document
                || ct == ControlType.CheckBox
                || ct == ControlType.RadioButton
                || ct == ControlType.ComboBox
                || ct == ControlType.ListItem
                || ct == ControlType.MenuItem
                || ct == ControlType.TabItem
                || ct == ControlType.TreeItem
                || ct == ControlType.Hyperlink
                || ct == ControlType.Slider
                || ct == ControlType.Spinner
                || ct == ControlType.SplitButton
                || ct == ControlType.Window;
        }

        private static bool BoolProp(AutomationElement el, AutomationProperty prop, bool fallback)
        {
            object raw = el.GetCachedPropertyValue(prop, true);
            return raw is bool ? (bool)raw : fallback;
        }

        private static void Walk(
            AutomationElement el,
            int rawDepth,
            int emitDepth,
            int maxDepth,
            int maxElements,
            ref int walked,
            ref bool truncated,
            double scale,
            CacheRequest cache,
            TreeWalker walker,
            List<string> lines)
        {
            if (lines.Count >= maxElements || walked >= MaxWalkedNodes || rawDepth > maxDepth)
            {
                if (lines.Count >= maxElements || walked >= MaxWalkedNodes) truncated = true;
                return;
            }
            walked++;

            string rid = null;
            ControlType ct = null;
            string name = "";
            string autoId = "";
            bool enabled = true;
            bool password = false;
            bool focused = false;
            Rect bounds = Rect.Empty;
            var actions = new List<string>();
            string valText = null;
            bool hasVal = false;
            bool readOnly = false;
            string stateTag = null;

            try
            {
                rid = RuntimeIdString(el);
                ct = el.GetCachedPropertyValue(AutomationElement.ControlTypeProperty, true) as ControlType;
                name = el.GetCachedPropertyValue(AutomationElement.NameProperty, true) as string ?? "";
                autoId = el.GetCachedPropertyValue(AutomationElement.AutomationIdProperty, true) as string ?? "";
                enabled = BoolProp(el, AutomationElement.IsEnabledProperty, true);
                password = BoolProp(el, AutomationElement.IsPasswordProperty, false);
                focused = BoolProp(el, AutomationElement.HasKeyboardFocusProperty, false);
                object rectObj = el.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty, true);
                if (rectObj is Rect) bounds = (Rect)rectObj;

                if (BoolProp(el, AutomationElement.IsInvokePatternAvailableProperty, false))
                    actions.Add("invoke");
                if (BoolProp(el, AutomationElement.IsTogglePatternAvailableProperty, false))
                {
                    actions.Add("toggle");
                    object tsObj = el.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
                    if (tsObj is ToggleState)
                        stateTag = "toggle=" + ((ToggleState)tsObj).ToString().ToLowerInvariant();
                }
                if (BoolProp(el, AutomationElement.IsSelectionItemPatternAvailableProperty, false))
                {
                    actions.Add("select");
                    object selObj = el.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
                    if (selObj is bool && (bool)selObj)
                        stateTag = "selected";
                }
                if (BoolProp(el, AutomationElement.IsExpandCollapsePatternAvailableProperty, false))
                {
                    object ecsObj = el.GetCachedPropertyValue(ExpandCollapsePattern.ExpandCollapseStateProperty, true);
                    if (ecsObj is ExpandCollapseState)
                    {
                        var ecs = (ExpandCollapseState)ecsObj;
                        if (ecs == ExpandCollapseState.Collapsed) actions.Add("expand");
                        else if (ecs == ExpandCollapseState.Expanded) actions.Add("collapse");
                        else actions.Add("expand");
                    }
                    else
                    {
                        actions.Add("expand");
                    }
                }
                if (BoolProp(el, AutomationElement.IsValuePatternAvailableProperty, false))
                {
                    hasVal = true;
                    readOnly = BoolProp(el, ValuePattern.IsReadOnlyProperty, false);
                    if (!readOnly && !password) actions.Add("set_value");
                    valText = password ? "***" : el.GetCachedPropertyValue(ValuePattern.ValueProperty, true) as string;
                }
            }
            catch
            {
                return;
            }

            bool meaningful = rawDepth == 0
                || !string.IsNullOrWhiteSpace(name)
                || actions.Count > 0
                || hasVal
                || IsInteractiveType(ct);

            int nextEmitDepth = emitDepth;
            if (meaningful && !string.IsNullOrEmpty(rid))
            {
                Snapshot[rid] = el;
                var sb = new StringBuilder();
                if (emitDepth > 0) sb.Append(' ', Math.Min(emitDepth, 8) * 2);
                sb.Append('[').Append(rid).Append("] ").Append(ShortControlType(ct));
                if (!string.IsNullOrWhiteSpace(name))
                    sb.Append(" \"").Append(Clip(name, 64).Replace("\"", "\\\"")).Append('"');
                else if (!string.IsNullOrWhiteSpace(autoId))
                    sb.Append(" #").Append(Clip(autoId, 32));
                if (hasVal && !string.IsNullOrEmpty(valText))
                    sb.Append(" val=\"").Append(Clip(valText, 48).Replace("\"", "\\\"")).Append('"');
                if (!bounds.IsEmpty && bounds.Width > 0 && bounds.Height > 0)
                {
                    int cx = (int)Math.Round((bounds.X + bounds.Width / 2.0) * scale);
                    int cy = (int)Math.Round((bounds.Y + bounds.Height / 2.0) * scale);
                    sb.Append(" @(").Append(cx).Append(',').Append(cy).Append(')');
                }
                if (actions.Count > 0)
                    sb.Append(" [").Append(string.Join(",", actions)).Append(']');
                if (!string.IsNullOrEmpty(stateTag))
                    sb.Append(' ').Append(stateTag);
                if (!enabled)
                    sb.Append(" [disabled]");
                if (focused)
                    sb.Append(" [focused]");
                lines.Add(sb.ToString());
                nextEmitDepth = emitDepth + 1;
            }

            if (rawDepth >= maxDepth || lines.Count >= maxElements || walked >= MaxWalkedNodes) return;

            AutomationElement child = null;
            try
            {
                child = walker.GetFirstChild(el, cache);
            }
            catch
            {
                child = null;
            }
            while (child != null)
            {
                if (lines.Count >= maxElements || walked >= MaxWalkedNodes)
                {
                    truncated = true;
                    break;
                }
                Walk(child, rawDepth + 1, nextEmitDepth, maxDepth, maxElements, ref walked, ref truncated, scale, cache, walker, lines);
                try
                {
                    child = walker.GetNextSibling(child, cache);
                }
                catch
                {
                    child = null;
                }
            }
        }

        private static AutomationElement Lookup(string elementId)
        {
            AutomationElement el;
            if (string.IsNullOrWhiteSpace(elementId) || !Snapshot.TryGetValue(elementId.Trim(), out el))
                return null;
            return el;
        }

        private static Dictionary<string, object> InvokeElement(string elementId, string action)
        {
            var el = Lookup(elementId);
            if (el == null) return Err("unknown or stale element_id; run a tree action first");
            try
            {
                if (el.Current.IsEnabled == false) return Err("element is disabled");
            }
            catch (ElementNotAvailableException)
            {
                return Err("element is no longer available; run a tree action again");
            }

            try
            {
                if (action == "focus")
                {
                    el.SetFocus();
                    return new Dictionary<string, object> { { "ok", true }, { "used", "focus" } };
                }
                if (action == "toggle")
                {
                    var pat = (TogglePattern)el.GetCurrentPattern(TogglePattern.Pattern);
                    pat.Toggle();
                    return new Dictionary<string, object> { { "ok", true }, { "used", "toggle" } };
                }
                if (action == "select")
                {
                    var pat = (SelectionItemPattern)el.GetCurrentPattern(SelectionItemPattern.Pattern);
                    pat.Select();
                    return new Dictionary<string, object> { { "ok", true }, { "used", "select" } };
                }
                if (action == "expand" || action == "collapse")
                {
                    var pat = (ExpandCollapsePattern)el.GetCurrentPattern(ExpandCollapsePattern.Pattern);
                    if (action == "expand") pat.Expand();
                    else pat.Collapse();
                    return new Dictionary<string, object> { { "ok", true }, { "used", action } };
                }

                object rawPat;
                if (el.TryGetCurrentPattern(InvokePattern.Pattern, out rawPat))
                {
                    ((InvokePattern)rawPat).Invoke();
                    return new Dictionary<string, object> { { "ok", true }, { "used", "invoke" } };
                }
                if (el.TryGetCurrentPattern(TogglePattern.Pattern, out rawPat))
                {
                    ((TogglePattern)rawPat).Toggle();
                    return new Dictionary<string, object> { { "ok", true }, { "used", "toggle" } };
                }
                if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out rawPat))
                {
                    ((SelectionItemPattern)rawPat).Select();
                    return new Dictionary<string, object> { { "ok", true }, { "used", "select" } };
                }
                if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out rawPat))
                {
                    var ecs = ((ExpandCollapsePattern)rawPat);
                    if (ecs.Current.ExpandCollapseState == ExpandCollapseState.Expanded) ecs.Collapse();
                    else ecs.Expand();
                    return new Dictionary<string, object> { { "ok", true }, { "used", "expand_collapse" } };
                }
                return Err("element does not support invoke, toggle, select, or expand; use click @(x,y) instead");
            }
            catch (ElementNotAvailableException)
            {
                return Err("element disappeared before action ran; run a tree action again");
            }
            catch (Exception ex)
            {
                return Err(ex.Message);
            }
        }

        private static Dictionary<string, object> SetElementValue(string elementId, string text)
        {
            var el = Lookup(elementId);
            if (el == null) return Err("unknown or stale element_id; run a tree action first");
            try
            {
                if (el.Current.IsPassword) return Err("refused: target control is a password field");
                if (el.Current.IsEnabled == false) return Err("element is disabled");
                object rawPat;
                if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out rawPat))
                    return Err("element does not support set_value; click @(x,y) and use type instead");
                var vp = (ValuePattern)rawPat;
                if (vp.Current.IsReadOnly) return Err("element value is read-only");
                vp.SetValue(text ?? "");
                return new Dictionary<string, object> { { "ok", true } };
            }
            catch (ElementNotAvailableException)
            {
                return Err("element disappeared before set_value ran; run a tree action again");
            }
            catch (Exception ex)
            {
                return Err(ex.Message);
            }
        }
    }
}
