// Targeted single-window Windows UI Automation worker for Nexon's computer use.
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
        private const int MaxTextChars = 20000;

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
            AutomationElement.IsScrollItemPatternAvailableProperty,
            AutomationElement.IsRangeValuePatternAvailableProperty,
            AutomationElement.IsTextPatternAvailableProperty,
            ValuePattern.ValueProperty,
            ValuePattern.IsReadOnlyProperty,
            RangeValuePattern.ValueProperty,
            RangeValuePattern.IsReadOnlyProperty,
            TogglePattern.ToggleStateProperty,
            SelectionItemPattern.IsSelectedProperty,
            ExpandCollapsePattern.ExpandCollapseStateProperty,
        };

        private static readonly Dictionary<string, AutomationElement> Snapshot =
            new Dictionary<string, AutomationElement>(StringComparer.Ordinal);

        // What the tree/table read saw for each element, so an action by id can be checked against
        // the live control before it runs: a control that moved, changed name or went away is
        // reported as stale_target instead of being acted on blind.
        private sealed class ElementRecord
        {
            public AutomationElement Element;
            public string Role;
            public string Name;
            public Rect Bounds;
            public bool Password;
            public bool Enabled;
            // The table/tree read that produced this record: an action must name the snapshot it
            // was approved against, so an id read by another read or another conversation cannot
            // resolve against a later table that reused the same `#N` or runtime id.
            public long Snapshot;
        }

        private static readonly Dictionary<string, ElementRecord> SnapshotRecords =
            new Dictionary<string, ElementRecord>(StringComparer.Ordinal);

        // The numbered interactive table returned with a batch (`#1`, `#2`, ...).
        private static readonly Dictionary<string, ElementRecord> Table =
            new Dictionary<string, ElementRecord>(StringComparer.Ordinal);

        // Monotonic across every table/tree read and every reset; never reused within a worker.
        private static long SnapshotSeq = 0;

        private static string RoleName(ControlType ct)
        {
            return ShortControlType(ct).ToLowerInvariant();
        }

        private static CacheRequest LiveCache()
        {
            // No properties cached: the element returned reads live values from the provider.
            return new CacheRequest
            {
                AutomationElementMode = AutomationElementMode.Full,
                TreeScope = TreeScope.Element,
            };
        }

        private static bool Near(Rect a, Rect b)
        {
            if (a.IsEmpty && b.IsEmpty) return true;
            if (a.IsEmpty || b.IsEmpty) return false;
            return Math.Abs(a.X - b.X) <= 2 && Math.Abs(a.Y - b.Y) <= 2
                && Math.Abs(a.Width - b.Width) <= 2 && Math.Abs(a.Height - b.Height) <= 2;
        }

        // Verify an element id (numbered table id or tree runtime id) against the live control.
        // Returns the fresh element and its live bounds, or an error naming stale_target.
        private static ElementRecord VerifyRecord(string elementId, string need, long expectedSnapshot, out AutomationElement fresh, out Rect liveBounds, out string error)
        {
            fresh = null;
            liveBounds = Rect.Empty;
            error = null;
            var key = (elementId ?? "").Trim();
            ElementRecord rec = null;
            if (key.StartsWith("#"))
            {
                if (!Table.TryGetValue(key, out rec)) rec = null;
            }
            else if (!SnapshotRecords.TryGetValue(key, out rec))
            {
                rec = null;
            }
            if (rec == null)
            {
                error = "stale_target: unknown or expired element_id; read the screen again";
                return null;
            }
            if (expectedSnapshot <= 0)
            {
                error = "stale_target: the element_id is not bound to the screen read that listed it; read the screen again";
                return null;
            }
            if (rec.Snapshot != expectedSnapshot)
            {
                error = "stale_target: the screen was read again after this element_id was listed; read the screen again";
                return null;
            }
            ControlType ct;
            string name;
            bool enabled;
            bool password;
            Rect bounds;
            try
            {
                fresh = rec.Element.GetUpdatedCache(LiveCache());
                ct = fresh.Current.ControlType;
                name = fresh.Current.Name ?? "";
                enabled = fresh.Current.IsEnabled;
                password = fresh.Current.IsPassword;
                bounds = fresh.Current.BoundingRectangle;
            }
            catch (Exception)
            {
                error = "stale_target: element is no longer available; read the screen again";
                return null;
            }
            string role = RoleName(ct);
            if (role != rec.Role || Clip(name, 64) != rec.Name || !Near(bounds, rec.Bounds))
            {
                error = "stale_target: element changed since the screen was read; read the screen again";
                return null;
            }
            if (!enabled)
            {
                error = "element is disabled";
                return null;
            }
            if (need == "type" && password)
            {
                error = "refused: target control is a password field";
                return null;
            }
            liveBounds = bounds;
            return rec;
        }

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

        private static long ReadLong(Dictionary<string, object> req, string key)
        {
            object raw;
            if (!req.TryGetValue(key, out raw) || raw == null) return 0;
            try
            {
                return Convert.ToInt64(raw, CultureInfo.InvariantCulture);
            }
            catch
            {
                return 0;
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
            if (op == "reset")
            {
                // A scope switch (another conversation's batch) invalidates every id read before it.
                Snapshot.Clear();
                SnapshotRecords.Clear();
                Table.Clear();
                SnapshotSeq++;
                return new Dictionary<string, object> { { "ok", true }, { "snapshot", SnapshotSeq } };
            }
            if (op == "focused_sensitive")
            {
                // Whether the keyboard focus currently sits in a password field: text typed without
                // an element_id (or a key chord) would go into it. When the request names the
                // element that was focused for a type action, the live focused element is compared
                // with it by runtime id (not by name, which repeats and truncates).
                try
                {
                    var focused = AutomationElement.FocusedElement;
                    bool hasFocus = focused != null;
                    bool password = hasFocus && focused.Current.IsPassword;
                    var result = new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "focused", hasFocus },
                        { "password", password },
                        { "name", hasFocus ? Clip(focused.Current.Name ?? "", 64) : "" },
                    };
                    var elementId = ReadString(req, "elementId");
                    if (!string.IsNullOrEmpty(elementId))
                    {
                        var key = elementId.Trim();
                        ElementRecord rec = null;
                        if (key.StartsWith("#")) Table.TryGetValue(key, out rec);
                        else SnapshotRecords.TryGetValue(key, out rec);
                        result["matches"] = hasFocus && rec != null && SameRuntimeId(focused, rec.Element);
                    }
                    return result;
                }
                catch (Exception ex)
                {
                    return Err("could not read the focused control: " + ex.Message);
                }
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
            if (op == "table")
            {
                long hwndLong = 0;
                object rawHwnd;
                if (req.TryGetValue("hwnd", out rawHwnd) && rawHwnd != null)
                {
                    hwndLong = Convert.ToInt64(rawHwnd, CultureInfo.InvariantCulture);
                }
                if (hwndLong == 0) return Err("no target window handle");
                int maxElements = ReadInt(req, "maxElements", 60, 1, 300);
                int maxDepth = ReadInt(req, "maxDepth", 10, 1, MaxAllowedDepth);
                double scale = ReadDouble(req, "scale", 1.0);
                return ReadTable(new IntPtr(hwndLong), maxElements, maxDepth, scale);
            }
            if (op == "verify")
            {
                var elementId = ReadString(req, "elementId");
                var need = ReadString(req, "need");
                long snapshot = ReadLong(req, "snapshot");
                double scale = ReadDouble(req, "scale", 1.0);
                return VerifyCommand(elementId, need, snapshot, scale);
            }
            if (op == "focus")
            {
                var elementId = ReadString(req, "elementId");
                long snapshot = ReadLong(req, "snapshot");
                return FocusCommand(elementId, snapshot);
            }
            if (op == "invoke")
            {
                var elementId = ReadString(req, "elementId");
                var action = ReadString(req, "action");
                long snapshot = ReadLong(req, "snapshot");
                double? rangeValue = null;
                object rawValue;
                if (req.TryGetValue("value", out rawValue) && rawValue != null)
                {
                    try { rangeValue = Convert.ToDouble(rawValue, CultureInfo.InvariantCulture); }
                    catch { return Err("value must be a number"); }
                }
                return InvokeElement(elementId, string.IsNullOrEmpty(action) ? "invoke" : action, rangeValue, snapshot);
            }
            if (op == "set_value")
            {
                var elementId = ReadString(req, "elementId");
                var text = ReadString(req, "text");
                long snapshot = ReadLong(req, "snapshot");
                return SetElementValue(elementId, text, snapshot);
            }
            return Err("unknown UIA op: " + op);
        }

        private static bool SameRuntimeId(AutomationElement a, AutomationElement b)
        {
            try
            {
                if (a == null || b == null) return false;
                int[] ra = a.GetRuntimeId();
                int[] rb = b.GetRuntimeId();
                if (ra == null || rb == null || ra.Length == 0 || rb.Length == 0 || ra.Length != rb.Length) return false;
                for (int i = 0; i < ra.Length; i++) if (ra[i] != rb[i]) return false;
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static string RuntimeIdString(AutomationElement el)        {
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
            SnapshotRecords.Clear();
            long snapshot = ++SnapshotSeq;
            var lines = new List<string>();
            var walker = TreeWalker.ControlViewWalker;
            int walked = 0;
            bool truncated = false;

            Walk(root, 0, 0, maxDepth, maxElements, ref walked, ref truncated, scale, cache, walker, lines, snapshot);

            var result = new Dictionary<string, object>
            {
                { "ok", true },
                { "count", lines.Count },
                { "truncated", truncated },
                { "snapshot", snapshot },
                { "tree", string.Join("\n", lines) },
            };
            return result;
        }

        private sealed class TableEntry
        {
            public ElementRecord Rec;
            public string Value;
            public List<string> Actions;
            public string State;
            public bool Focused;
        }

        private static void WalkTable(
            AutomationElement el,
            int rawDepth,
            int maxDepth,
            CacheRequest cache,
            TreeWalker walker,
            List<TableEntry> entries,
            ref int walked,
            ref bool truncated,
            long snapshot)
        {
            if (walked >= MaxWalkedNodes || rawDepth > maxDepth) return;
            walked++;
            try
            {
                ControlType ct = el.GetCachedPropertyValue(AutomationElement.ControlTypeProperty, true) as ControlType;
                string name = el.GetCachedPropertyValue(AutomationElement.NameProperty, true) as string ?? "";
                string rid = RuntimeIdString(el);
                bool enabled = BoolProp(el, AutomationElement.IsEnabledProperty, true);
                bool password = BoolProp(el, AutomationElement.IsPasswordProperty, false);
                bool focused = BoolProp(el, AutomationElement.HasKeyboardFocusProperty, false);
                object rectObj = el.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty, true);
                Rect bounds = rectObj is Rect ? (Rect)rectObj : Rect.Empty;
                var actions = new List<string>();
                string stateTag = null;
                string valText = null;
                bool hasVal = false;
                if (BoolProp(el, AutomationElement.IsInvokePatternAvailableProperty, false)) actions.Add("invoke");
                if (BoolProp(el, AutomationElement.IsTogglePatternAvailableProperty, false))
                {
                    actions.Add("toggle");
                    object tsObj = el.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
                    if (tsObj is ToggleState) stateTag = "toggle=" + ((ToggleState)tsObj).ToString().ToLowerInvariant();
                }
                if (BoolProp(el, AutomationElement.IsSelectionItemPatternAvailableProperty, false))
                {
                    actions.Add("select");
                    object selObj = el.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
                    if (selObj is bool && (bool)selObj) stateTag = "selected";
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
                    bool readOnly = BoolProp(el, ValuePattern.IsReadOnlyProperty, false);
                    if (!readOnly && !password) actions.Add("set_value");
                    valText = password ? null : el.GetCachedPropertyValue(ValuePattern.ValueProperty, true) as string;
                }
                if (BoolProp(el, AutomationElement.IsScrollItemPatternAvailableProperty, false))
                {
                    actions.Add("scroll_into_view");
                }
                if (BoolProp(el, AutomationElement.IsRangeValuePatternAvailableProperty, false))
                {
                    bool rangeReadOnly = BoolProp(el, RangeValuePattern.IsReadOnlyProperty, false);
                    if (!rangeReadOnly && !password)
                    {
                        actions.Add("set_range");
                        if (!actions.Contains("set_value")) actions.Add("set_value");
                    }
                    if (!hasVal && !password)
                    {
                        object rv = el.GetCachedPropertyValue(RangeValuePattern.ValueProperty, true);
                        if (rv is double)
                        {
                            hasVal = true;
                            valText = Convert.ToString((double)rv, CultureInfo.InvariantCulture);
                        }
                    }
                }
                if (BoolProp(el, AutomationElement.IsTextPatternAvailableProperty, false))
                {
                    actions.Add("get_text");
                }
                // Password fields never enter the table, and the window root is not a control.
                bool interesting = !password && rid != null && ct != ControlType.Window
                    && (actions.Count > 0
                        || (IsInteractiveType(ct) && (!string.IsNullOrWhiteSpace(name) || !string.IsNullOrWhiteSpace(valText) || ct == ControlType.Edit)));
                if (interesting)
                {
                    var entry = new TableEntry();
                    entry.Rec = new ElementRecord
                    {
                        Element = el,
                        Role = RoleName(ct),
                        Name = Clip(name, 64),
                        Bounds = bounds,
                        Password = password,
                        Enabled = enabled,
                        Snapshot = snapshot,
                    };
                    entry.Value = hasVal && !string.IsNullOrEmpty(valText) ? Clip(valText, 48) : null;
                    entry.Actions = actions;
                    entry.State = stateTag;
                    entry.Focused = focused;
                    entries.Add(entry);
                }
            }
            catch
            {
                return;
            }
            if (rawDepth >= maxDepth || walked >= MaxWalkedNodes) return;
            AutomationElement child = null;
            try { child = walker.GetFirstChild(el, cache); }
            catch { child = null; }
            while (child != null)
            {
                if (walked >= MaxWalkedNodes) { truncated = true; break; }
                WalkTable(child, rawDepth + 1, maxDepth, cache, walker, entries, ref walked, ref truncated, snapshot);
                try { child = walker.GetNextSibling(child, cache); }
                catch { child = null; }
            }
        }

        private static Dictionary<string, object> ReadTable(IntPtr hwnd, int maxElements, int maxDepth, double scale)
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
            var entries = new List<TableEntry>();
            var walker = TreeWalker.ControlViewWalker;
            int walked = 0;
            bool truncated = false;
            long snapshot = ++SnapshotSeq;
            WalkTable(root, 0, maxDepth, cache, walker, entries, ref walked, ref truncated, snapshot);
            // Enabled actionable controls first, then other enabled ones, then disabled ones; the
            // model's attention follows the same order.
            var ordered = new List<TableEntry>();
            foreach (var entry in entries) if (entry.Rec.Enabled && entry.Actions.Count > 0) ordered.Add(entry);
            foreach (var entry in entries) if (entry.Rec.Enabled && entry.Actions.Count == 0) ordered.Add(entry);
            foreach (var entry in entries) if (!entry.Rec.Enabled) ordered.Add(entry);
            if (ordered.Count > maxElements) { ordered.RemoveRange(maxElements, ordered.Count - maxElements); truncated = true; }
            Table.Clear();
            var items = new List<Dictionary<string, object>>();
            for (int i = 0; i < ordered.Count; i++)
            {
                var entry = ordered[i];
                string id = "#" + (i + 1).ToString(CultureInfo.InvariantCulture);
                Table[id] = entry.Rec;
                var item = new Dictionary<string, object>
                {
                    { "id", id },
                    { "role", entry.Rec.Role },
                    { "name", Clip(entry.Rec.Name, 48) },
                    { "enabled", entry.Rec.Enabled },
                    { "focused", entry.Focused },
                };
                if (!string.IsNullOrEmpty(entry.Value) && entry.Value != entry.Rec.Name) item["value"] = Clip(entry.Value, 40);
                if (entry.Actions.Count > 0) item["actions"] = entry.Actions;
                if (!string.IsNullOrEmpty(entry.State)) item["state"] = entry.State;
                if (!entry.Rec.Bounds.IsEmpty && entry.Rec.Bounds.Width > 0 && entry.Rec.Bounds.Height > 0)
                {
                    item["x"] = (int)Math.Round(entry.Rec.Bounds.X * scale);
                    item["y"] = (int)Math.Round(entry.Rec.Bounds.Y * scale);
                    item["w"] = Math.Max(1, (int)Math.Round(entry.Rec.Bounds.Width * scale));
                    item["h"] = Math.Max(1, (int)Math.Round(entry.Rec.Bounds.Height * scale));
                }
                items.Add(item);
            }
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "count", items.Count },
                { "truncated", truncated },
                { "snapshot", snapshot },
                { "items", items },
            };
        }

        private static Dictionary<string, object> VerifyCommand(string elementId, string need, long snapshot, double scale)
        {
            AutomationElement fresh;
            Rect bounds;
            string error;
            var rec = VerifyRecord(elementId, need ?? "", snapshot, out fresh, out bounds, out error);
            if (rec == null) return Err(error);
            var result = new Dictionary<string, object>
            {
                { "ok", true },
                { "role", rec.Role },
                { "name", rec.Name },
            };
            if (!bounds.IsEmpty && bounds.Width > 0 && bounds.Height > 0)
            {
                result["x"] = (int)Math.Round(bounds.X * scale);
                result["y"] = (int)Math.Round(bounds.Y * scale);
                result["w"] = Math.Max(1, (int)Math.Round(bounds.Width * scale));
                result["h"] = Math.Max(1, (int)Math.Round(bounds.Height * scale));
                result["cx"] = (int)Math.Round((bounds.X + bounds.Width / 2.0) * scale);
                result["cy"] = (int)Math.Round((bounds.Y + bounds.Height / 2.0) * scale);
            }
            return result;
        }

        private static Dictionary<string, object> FocusCommand(string elementId, long snapshot)
        {
            AutomationElement fresh;
            Rect bounds;
            string error;
            var rec = VerifyRecord(elementId, "type", snapshot, out fresh, out bounds, out error);
            if (rec == null) return Err(error);
            try
            {
                fresh.SetFocus();
                return new Dictionary<string, object> { { "ok", true }, { "role", rec.Role }, { "name", rec.Name } };
            }
            catch (ElementNotAvailableException)
            {
                return Err("stale_target: element disappeared before focus; read the screen again");
            }
            catch (Exception ex)
            {
                return Err(ex.Message);
            }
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
            List<string> lines,
            long snapshot)
        {
            if (rawDepth > maxDepth) return;
            if (lines.Count >= maxElements || walked >= MaxWalkedNodes)
            {
                // Another node exists that the limits do not let us read.
                truncated = true;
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
                if (BoolProp(el, AutomationElement.IsScrollItemPatternAvailableProperty, false))
                {
                    actions.Add("scroll_into_view");
                }
                if (BoolProp(el, AutomationElement.IsRangeValuePatternAvailableProperty, false))
                {
                    bool rangeReadOnly = BoolProp(el, RangeValuePattern.IsReadOnlyProperty, false);
                    if (!rangeReadOnly && !password)
                    {
                        actions.Add("set_range");
                        if (!actions.Contains("set_value")) actions.Add("set_value");
                    }
                    if (!hasVal && !password)
                    {
                        object rv = el.GetCachedPropertyValue(RangeValuePattern.ValueProperty, true);
                        if (rv is double)
                        {
                            hasVal = true;
                            valText = Convert.ToString((double)rv, CultureInfo.InvariantCulture);
                        }
                    }
                }
                if (BoolProp(el, AutomationElement.IsTextPatternAvailableProperty, false))
                {
                    actions.Add("get_text");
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
                SnapshotRecords[rid] = new ElementRecord
                {
                    Element = el,
                    Role = RoleName(ct),
                    Name = Clip(name, 64),
                    Bounds = bounds,
                    Password = password,
                    Enabled = enabled,
                    Snapshot = snapshot,
                };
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

            if (rawDepth >= maxDepth) return;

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
                // A child that exists while the limits are spent is what makes the tree truncated.
                // When the last line exactly fills maxElements and no child remains, it is complete.
                if (lines.Count >= maxElements || walked >= MaxWalkedNodes)
                {
                    truncated = true;
                    break;
                }
                Walk(child, rawDepth + 1, nextEmitDepth, maxDepth, maxElements, ref walked, ref truncated, scale, cache, walker, lines, snapshot);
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

        private static Dictionary<string, object> InvokeElement(string elementId, string action, double? rangeValue, long snapshot)
        {
            AutomationElement el;
            Rect bounds;
            string error;
            var rec = VerifyRecord(elementId, action == "focus" ? "focus" : "invoke", snapshot, out el, out bounds, out error);
            if (rec == null) return Err(error);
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
                if (action == "scroll_into_view")
                {
                    var pat = (ScrollItemPattern)el.GetCurrentPattern(ScrollItemPattern.Pattern);
                    pat.ScrollIntoView();
                    return new Dictionary<string, object> { { "ok", true }, { "used", "scroll_into_view" } };
                }
                if (action == "set_range")
                {
                    if (el.Current.IsPassword) return Err("refused: target control is a password field");
                    if (!rangeValue.HasValue || double.IsNaN(rangeValue.Value) || double.IsInfinity(rangeValue.Value))
                        return Err("set_range needs a finite numeric value");
                    var pat = (RangeValuePattern)el.GetCurrentPattern(RangeValuePattern.Pattern);
                    if (pat.Current.IsReadOnly) return Err("element range is read-only");
                    pat.SetValue(rangeValue.Value);
                    return new Dictionary<string, object> { { "ok", true }, { "used", "set_range" } };
                }
                if (action == "get_text")
                {
                    if (el.Current.IsPassword) return Err("refused: target control is a password field");
                    var pat = (TextPattern)el.GetCurrentPattern(TextPattern.Pattern);
                    // Read at most one character past the cap: a huge document is not materialized
                    // just to throw almost all of it away.
                    var text = pat.DocumentRange.GetText(MaxTextChars + 1) ?? "";
                    bool textTruncated = text.Length > MaxTextChars;
                    if (textTruncated) text = text.Substring(0, MaxTextChars);
                    var textResult = new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "used", "get_text" },
                        { "text", text },
                    };
                    if (textTruncated) textResult["textTruncated"] = true;
                    return textResult;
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
                return Err("element does not support invoke, toggle, select, expand, scroll_into_view, set_range or get_text; use click with its element_id or @(x,y) instead");
            }
            catch (ElementNotAvailableException)
            {
                return Err("stale_target: element disappeared before action ran; read the screen again");
            }
            catch (Exception ex)
            {
                return Err(ex.Message);
            }
        }

        private static Dictionary<string, object> SetElementValue(string elementId, string text, long snapshot)
        {
            AutomationElement el;
            Rect bounds;
            string error;
            var rec = VerifyRecord(elementId, "set_value", snapshot, out el, out bounds, out error);
            if (rec == null) return Err(error);
            try
            {
                if (el.Current.IsPassword) return Err("refused: target control is a password field");
                object rawPat;
                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out rawPat))
                {
                    var vp = (ValuePattern)rawPat;
                    if (vp.Current.IsReadOnly) return Err("element value is read-only");
                    vp.SetValue(text ?? "");
                    return new Dictionary<string, object> { { "ok", true } };
                }
                if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out rawPat))
                {
                    var rv = (RangeValuePattern)rawPat;
                    if (rv.Current.IsReadOnly) return Err("element range is read-only");
                    double number;
                    if (!double.TryParse((text ?? "").Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out number)
                        || double.IsNaN(number) || double.IsInfinity(number))
                        return Err("set_value on a range control needs a finite number");
                    rv.SetValue(number);
                    return new Dictionary<string, object> { { "ok", true } };
                }
                return Err("element does not support set_value; click with its element_id and use type instead");
            }
            catch (ElementNotAvailableException)
            {
                return Err("stale_target: element disappeared before set_value ran; read the screen again");
            }
            catch (Exception ex)
            {
                return Err(ex.Message);
            }
        }
    }
}
