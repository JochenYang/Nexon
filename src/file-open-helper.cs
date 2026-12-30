// Windows Shell file-association helper for Nexon's file open menu.
// Compiled on demand with the built-in .NET Framework 4.x C# compiler (C# 5 syntax only).
// Long-lived worker: one JSON request per line on stdin, one JSON answer per line on stdout.
// A separate one-shot invocation (`--choose <path>`) hosts the modal SHOpenWithDialog.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using Microsoft.Win32;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

namespace Nexon.FileOpen
{
    internal static class Program
    {
        private const int MaxHandlers = 32;
        private const int MaxIconBytes = 65536;
        private const int IconSize = 32;
        private const uint OaifExec = 0x00000004;

        private static readonly Guid ClsidApplicationAssociationRegistration = new Guid("591209c7-767b-42b2-9fba-44ee4615f2c7");
        private static readonly Guid IidIShellItem = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
        private static readonly Guid BhidDataObject = new Guid("b8c0bd9f-ed24-455c-83e6-d5390c4fe8c4");
        private static readonly Guid IidIDataObject = new Guid("0000010e-0000-0000-c000-000000000046");

        [ComImport]
        [Guid("4e530b0a-e611-4c77-a3ac-9031d022281b")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IApplicationAssociationRegistration
        {
            [PreserveSig]
            int QueryCurrentDefault(
                [MarshalAs(UnmanagedType.LPWStr)] string pszQuery,
                int atQueryType,
                int alQueryLevel,
                [MarshalAs(UnmanagedType.LPWStr)] out string ppszAssociation);

            [PreserveSig]
            int QueryAppIsDefault(
                [MarshalAs(UnmanagedType.LPWStr)] string pszQuery,
                int atQueryType,
                int alQueryLevel,
                [MarshalAs(UnmanagedType.LPWStr)] string pszAppRegistryName,
                out int pfDefault);

            [PreserveSig]
            int QueryAppIsDefaultAll(int alQueryLevel, [MarshalAs(UnmanagedType.LPWStr)] string pszAppRegistryName, out int pfDefault);

            [PreserveSig]
            int SetAppAsDefault([MarshalAs(UnmanagedType.LPWStr)] string pszAppRegistryName, [MarshalAs(UnmanagedType.LPWStr)] string pszSet, int atSetType);

            [PreserveSig]
            int SetAppAsDefaultAll([MarshalAs(UnmanagedType.LPWStr)] string pszAppRegistryName);

            [PreserveSig]
            int ClearUserAssociations();
        }

        [ComImport]
        [Guid("F04061AC-1659-4A3F-A954-775AA57FC083")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAssocHandler
        {
            [PreserveSig]
            int GetName([MarshalAs(UnmanagedType.LPWStr)] out string ppszName);

            [PreserveSig]
            int GetUIName([MarshalAs(UnmanagedType.LPWStr)] out string ppszUIName);

            [PreserveSig]
            int GetIconLocation([MarshalAs(UnmanagedType.LPWStr)] out string ppszPath, out int pIndex);

            [PreserveSig]
            int IsRecommended();

            [PreserveSig]
            int MakeDefault([MarshalAs(UnmanagedType.LPWStr)] string pszDescription);

            [PreserveSig]
            int Invoke([MarshalAs(UnmanagedType.Interface)] IDataObject pDataObject);

            [PreserveSig]
            int CreateInvoker([MarshalAs(UnmanagedType.Interface)] IDataObject pDataObject, out IntPtr ppInvoker);
        }

        [ComImport]
        [Guid("973810ae-9599-4b88-9e4d-6ee98c9552da")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IEnumAssocHandlers
        {
            [PreserveSig]
            int Next(uint count, [MarshalAs(UnmanagedType.Interface)] out IAssocHandler handler, out uint fetched);
        }

        [ComImport]
        [Guid("36db0196-9665-46d1-9ba7-d3709eecf9ed")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IObjectWithAppUserModelID
        {
            [PreserveSig]
            int SetAppID([MarshalAs(UnmanagedType.LPWStr)] string pszAppID);

            [PreserveSig]
            int GetAppID([MarshalAs(UnmanagedType.LPWStr)] out string ppszAppID);
        }

        [ComImport]
        [Guid("71e806fb-8dee-46fc-bf8c-7748a8a1ae13")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IObjectWithProgID
        {
            [PreserveSig]
            int SetProgID([MarshalAs(UnmanagedType.LPWStr)] string pszProgID);

            [PreserveSig]
            int GetProgID([MarshalAs(UnmanagedType.LPWStr)] out string ppszProgID);
        }

        [ComImport]
        [Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IShellItem
        {
            [PreserveSig]
            int BindToHandler(
                IntPtr pbc,
                ref Guid bhid,
                ref Guid riid,
                [MarshalAs(UnmanagedType.Interface)] out IDataObject data);
        }

        [StructLayout(LayoutKind.Sequential, Pack = 8, CharSet = CharSet.Unicode)]
        private struct OPENASINFO
        {
            [MarshalAs(UnmanagedType.LPWStr)]
            public string pcszFile;

            [MarshalAs(UnmanagedType.LPWStr)]
            public string pcszClass;

            public int oaifInFlags;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHAssocEnumHandlers(
            string pszExtra,
            int afFilter,
            [MarshalAs(UnmanagedType.Interface)] out IEnumAssocHandlers ppEnumHandler);

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHCreateItemFromParsingName(
            string pszPath,
            IntPtr pbc,
            ref Guid riid,
            out IntPtr ppv);

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHDefExtractIconW(
            string pszIconFile,
            int iIndex,
            uint uFlags,
            out IntPtr phiconLarge,
            out IntPtr phiconSmall,
            uint nIconSize);

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHOpenWithDialog(IntPtr hwndParent, ref OPENASINFO poainfo);

        [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
        private static extern int AssocQueryStringW(
            int flags,
            int str,
            string pszAssoc,
            string pszExtra,
            StringBuilder pszOut,
            ref uint pcchOut);

        [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
        private static extern int SHLoadIndirectString(
            string pszSource,
            StringBuilder pszOutBuf,
            int cchOutBuf,
            IntPtr ppvReserved);

        [DllImport("user32.dll")]
        private static extern bool DestroyIcon(IntPtr hIcon);

        [DllImport("ole32.dll")]
        private static extern int OleInitialize(IntPtr pvReserved);

        [DllImport("ole32.dll")]
        private static extern void OleUninitialize();

        private sealed class Candidate
        {
            public string Id;
            public string Name;
            public string IconDataUrl;
            public bool IsDefault;
            public string Identity;
            public string Kind;
        }

        // Extensions that prove an application handles text/code, used to tell code editors apart
        // from media players that also register media container extensions such as .ts.
        // Deliberately excludes ".ts" (also MPEG-2 transport stream) and other media-ambiguous suffixes.
        private static readonly string[] TextMarkerExtensions = new string[] {
            ".txt", ".md", ".json", ".js", ".tsx", ".py", ".html", ".xml", ".yaml",
            ".yml", ".csv", ".ini", ".log", ".sql", ".cs", ".cpp", ".java", ".go", ".sh", ".css", ".ps1"
        };

        private static string AssocValue(string keyPath, string name)
        {
            using (RegistryKey key = Registry.ClassesRoot.OpenSubKey(keyPath))
            {
                if (key == null) return null;
                object raw = key.GetValue(name);
                string text = raw as string;
                return text == null ? null : Environment.ExpandEnvironmentVariables(text);
            }
        }

        private static string[] ShellVerbs(string keyPath)
        {
            using (RegistryKey key = Registry.ClassesRoot.OpenSubKey(keyPath))
            {
                if (key == null) return new string[0];
                string[] names = key.GetSubKeyNames();
                for (int i = 0; i < names.Length; i++) names[i] = names[i].ToLowerInvariant();
                return names;
            }
        }

        private static bool HasPlaybackVerbs(string[] verbs)
        {
            for (int i = 0; i < verbs.Length; i++)
            {
                string v = verbs[i];
                if (v == "play" || v == "enqueue" || v.StartsWith("playwith", StringComparison.Ordinal)
                    || v.StartsWith("addtoplaylist", StringComparison.Ordinal) || v.Contains("playlist")) return true;
            }
            return false;
        }

        // Classify a handler without relying on product names or language-specific UI strings:
        // a media player registers playback verbs (play / enqueue / playlist) or declares only
        // media container extensions in its Capabilities\FileAssociations.
        private static readonly string[] MediaExtensions = new string[] {
            ".aac", ".ac3", ".ape", ".aiff", ".avi", ".avif", ".bmp", ".flac", ".flv", ".gif",
            ".heic", ".jpg", ".jpeg", ".m4a", ".m4v", ".mkv", ".mov", ".mp3", ".mp4", ".mpeg",
            ".mpg", ".ogg", ".opus", ".png", ".psd", ".raw", ".rmvb", ".svg", ".tif", ".tiff",
            ".ts", ".wav", ".webm", ".webp", ".wma", ".wmv"
        };

        private static string ClassifyHandlerKind(string handlerName, string progId, string appId)
        {
            string keyRoot = !string.IsNullOrEmpty(progId) ? progId : null;
            string[] verbs = keyRoot != null ? ShellVerbs(keyRoot + "\\shell") : new string[0];
            if (verbs.Length == 0 && !string.IsNullOrEmpty(handlerName) && handlerName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            {
                string exeName = Path.GetFileName(handlerName);
                verbs = ShellVerbs("Applications\\" + exeName + "\\shell");
                if (keyRoot == null) keyRoot = null;
            }

            // Capabilities\FileAssociations registered by this executable (per-machine or per-user).
            HashSet<string> declaredExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string exeFull = handlerName != null && handlerName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? handlerName : null;
            RegistryKey[] hives = new RegistryKey[] { Registry.LocalMachine, Registry.CurrentUser };
            foreach (RegistryKey hive in hives)
            {
                using (RegistryKey rk = hive.OpenSubKey(@"SOFTWARE\RegisteredApplications"))
                {
                    if (rk == null) continue;
                    foreach (string name in rk.GetValueNames())
                    {
                        string capRel = rk.GetValue(name) as string;
                        if (string.IsNullOrEmpty(capRel)) continue;
                        using (RegistryKey cap = hive.OpenSubKey(capRel))
                        {
                            if (cap == null) continue;
                            using (RegistryKey fa = hive.OpenSubKey(capRel + @"\FileAssociations"))
                            {
                                if (fa == null) continue;
                                foreach (string extName in fa.GetValueNames())
                                {
                                    string assocProg = fa.GetValue(extName) as string;
                                    bool match = !string.IsNullOrEmpty(progId)
                                        && string.Equals(assocProg, progId, StringComparison.OrdinalIgnoreCase);
                                    if (!match)
                                    {
                                        string icon = cap.GetValue("ApplicationIcon") as string;
                                        if (icon != null && !string.IsNullOrEmpty(exeFull))
                                        {
                                            match = string.Equals(Path.GetFileName(icon.Split(',')[0].Trim('"')),
                                                Path.GetFileName(exeFull), StringComparison.OrdinalIgnoreCase);
                                        }
                                    }
                                    if (match) declaredExts.Add(extName);
                                }
                            }
                        }
                    }
                }
            }

            int textCount = 0;
            foreach (string ext in TextMarkerExtensions) if (declaredExts.Contains(ext)) textCount++;
            bool playbackVerbs = HasPlaybackVerbs(verbs);
            // Pure audio/video players: playback verbs plus no text-format capability.
            if (playbackVerbs && textCount == 0) return "mediaPlayer";
            // Media-only suites: most declared extensions are audio/video/image containers and there
            // are no text formats (so a non-media tool declaring many formats is never misclassified).
            int mediaCount = 0;
            foreach (string ext in MediaExtensions) if (declaredExts.Contains(ext)) mediaCount++;
            if (declaredExts.Count >= 8 && textCount == 0 && mediaCount >= 6) return "mediaEditor";
            return "general";
        }

        private static void ReleaseCom(object value)
        {
            if (value == null) return;
            try { Marshal.ReleaseComObject(value); } catch { }
        }

        private static string NormalizePathLower(string value)
        {
            if (string.IsNullOrEmpty(value)) return null;
            try { return Path.GetFullPath(value).ToLowerInvariant(); } catch { return null; }
        }

        private static string IdentityOfHandler(string name)
        {
            string trimmed = name == null ? "" : name.Trim();
            if (trimmed.Length == 0) return "";
            if (File.Exists(trimmed))
            {
                string normalized = NormalizePathLower(trimmed);
                if (!string.IsNullOrEmpty(normalized)) return normalized;
            }
            return trimmed.ToLowerInvariant();
        }

        private static string HashId(string identity)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(identity ?? ""));
                StringBuilder sb = new StringBuilder(32);
                for (int i = 0; i < 16; i++) sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }

        // ASSOCSTR values from shlwapi.h: ASSOCSTR_EXECUTABLE = 2, ASSOCSTR_APPID = 21.
        private static string AssocQueryStringValue(int str, string assoc)
        {
            if (string.IsNullOrEmpty(assoc)) return null;
            try
            {
                uint length = 0;
                int hr = AssocQueryStringW(0, str, assoc, null, null, ref length);
                if (hr != 1 && hr != 0) return null;
                if (length == 0 || length > 32768) return null;
                StringBuilder sb = new StringBuilder((int)length + 1);
                length = (uint)sb.Capacity;
                hr = AssocQueryStringW(0, str, assoc, null, sb, ref length);
                if (hr < 0) return null;
                string value = sb.ToString().Trim();
                return value.Length == 0 ? null : value;
            }
            catch
            {
                return null;
            }
        }

        private static void QueryDefaultAssociation(string ext, out string progId, out string appId, out string exePath)
        {
            progId = null;
            appId = null;
            exePath = null;
            try
            {
                Type type = Type.GetTypeFromCLSID(ClsidApplicationAssociationRegistration);
                if (type == null) return;
                object instance = Activator.CreateInstance(type);
                if (instance == null) return;
                try
                {
                    IApplicationAssociationRegistration reg = (IApplicationAssociationRegistration)instance;
                    string value;
                    int hr = reg.QueryCurrentDefault(ext, 0, 1, out value);
                    if (hr >= 0 && !string.IsNullOrEmpty(value)) progId = value.Trim();
                }
                finally
                {
                    ReleaseCom(instance);
                }
            }
            catch
            {
                progId = null;
            }
            if (!string.IsNullOrEmpty(progId))
            {
                appId = AssocQueryStringValue(21, progId);
                exePath = AssocQueryStringValue(2, progId);
            }
        }

        private static string ReadHandlerString(IAssocHandler handler, bool uiName)
        {
            try
            {
                string value;
                int hr = uiName ? handler.GetUIName(out value) : handler.GetName(out value);
                if (hr < 0 || value == null) return null;
                string trimmed = value.Trim();
                return trimmed.Length == 0 ? null : trimmed;
            }
            catch
            {
                return null;
            }
        }

        private static string HandlerProgId(IAssocHandler handler)
        {
            try
            {
                IObjectWithProgID withProgId = handler as IObjectWithProgID;
                if (withProgId == null) return null;
                string value;
                int hr = withProgId.GetProgID(out value);
                if (hr < 0 || string.IsNullOrEmpty(value)) return null;
                return value.Trim();
            }
            catch
            {
                return null;
            }
        }

        private static string HandlerAppId(IAssocHandler handler)
        {
            try
            {
                IObjectWithAppUserModelID withAppId = handler as IObjectWithAppUserModelID;
                if (withAppId == null) return null;
                string value;
                int hr = withAppId.GetAppID(out value);
                if (hr < 0 || string.IsNullOrEmpty(value)) return null;
                return value.Trim();
            }
            catch
            {
                return null;
            }
        }

        private static bool MatchesDefault(
            string handlerAppId,
            string handlerProgId,
            string handlerName,
            string defaultAppId,
            string defaultProgId,
            string defaultExe)
        {
            if (!string.IsNullOrEmpty(defaultAppId) && !string.IsNullOrEmpty(handlerAppId)
                && string.Equals(defaultAppId, handlerAppId, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            if (!string.IsNullOrEmpty(defaultExe) && !string.IsNullOrEmpty(handlerName))
            {
                string handlerPath = NormalizePathLower(handlerName);
                string defaultPath = NormalizePathLower(defaultExe);
                if (!string.IsNullOrEmpty(handlerPath) && !string.IsNullOrEmpty(defaultPath)
                    && string.Equals(handlerPath, defaultPath, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            if (!string.IsNullOrEmpty(defaultProgId) && !string.IsNullOrEmpty(handlerProgId)
                && string.Equals(defaultProgId, handlerProgId, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            return false;
        }

        private static string DisplayNameFor(string uiName, string handlerName)
        {
            string display = (uiName ?? "").Trim();
            if (display.Length == 0) display = (handlerName ?? "").Trim();
            if (display.Length == 0) return display;
            if (display.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            {
                string baseName = null;
                try { baseName = Path.GetFileNameWithoutExtension(display); } catch { baseName = null; }
                if (!string.IsNullOrEmpty(baseName)) return baseName;
            }
            return display;
        }

        private static string EncodeBitmap(Image source)
        {
            if (source == null || source.Width <= 0 || source.Height <= 0) return null;
            using (Bitmap canvas = new Bitmap(IconSize, IconSize, PixelFormat.Format32bppArgb))
            {
                using (Graphics graphics = Graphics.FromImage(canvas))
                {
                    graphics.Clear(Color.Transparent);
                    graphics.CompositingMode = CompositingMode.SourceOver;
                    graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    graphics.SmoothingMode = SmoothingMode.HighQuality;
                    float scale = Math.Min((float)IconSize / (float)source.Width, (float)IconSize / (float)source.Height);
                    int destWidth = Math.Max(1, (int)Math.Round((double)source.Width * scale));
                    int destHeight = Math.Max(1, (int)Math.Round((double)source.Height * scale));
                    int left = (IconSize - destWidth) / 2;
                    int top = (IconSize - destHeight) / 2;
                    graphics.DrawImage(source, new Rectangle(left, top, destWidth, destHeight));
                }
                using (MemoryStream stream = new MemoryStream())
                {
                    canvas.Save(stream, ImageFormat.Png);
                    byte[] bytes = stream.ToArray();
                    if (bytes.Length == 0 || bytes.Length > MaxIconBytes) return null;
                    return "data:image/png;base64," + Convert.ToBase64String(bytes);
                }
            }
        }

        private static string IconFromExeFile(string exePath)
        {
            if (string.IsNullOrEmpty(exePath) || !exePath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return null;
            if (!Regex.IsMatch(exePath, @"^[A-Za-z]:[\\/]") || !File.Exists(exePath)) return null;
            IntPtr iconHandle = IntPtr.Zero;
            try
            {
                using (Icon extracted = Icon.ExtractAssociatedIcon(exePath))
                {
                    if (extracted == null) return null;
                    iconHandle = extracted.Handle;
                    using (Icon cloned = (Icon)extracted.Clone())
                    using (Bitmap bmp = cloned.ToBitmap())
                    {
                        return EncodeBitmap(bmp);
                    }
                }
            }
            catch
            {
                return null;
            }
            finally
            {
                if (iconHandle != IntPtr.Zero) DestroyIcon(iconHandle);
            }
        }

        private static string BuildIconDataUrl(string rawIconPath, int iconIndex, string handlerName)
        {
            try
            {
                if (string.IsNullOrWhiteSpace(rawIconPath))
                {
                    return IconFromExeFile(handlerName);
                }
                string location = rawIconPath.Trim();
                // Some handlers return "<path>,<index>" as one string.
                Match tail = Regex.Match(location, @"^(.*),(-?\d+)$");
                if (tail.Success)
                {
                    int parsedIndex;
                    if (int.TryParse(tail.Groups[2].Value, out parsedIndex))
                    {
                        location = tail.Groups[1].Value.Trim();
                        iconIndex = parsedIndex;
                    }
                }
                if (location.Length == 0) return IconFromExeFile(handlerName);
                if (location.StartsWith("@"))
                {
                    StringBuilder indirect = new StringBuilder(2048);
                    int ihr = SHLoadIndirectString(location, indirect, indirect.Capacity, IntPtr.Zero);
                    if (ihr < 0) return null;
                    location = indirect.ToString().Trim();
                    if (location.Length == 0) return null;
                }
                location = Environment.ExpandEnvironmentVariables(location);
                // Only local drive-absolute paths; never UNC, device paths or URIs.
                if (!Regex.IsMatch(location, @"^[A-Za-z]:[\\/]")) return IconFromExeFile(handlerName);
                string ext = Path.GetExtension(location).ToLowerInvariant();
                if (ext == ".exe" || ext == ".dll" || ext == ".ico" || ext == ".icl")
                {
                    if (!File.Exists(location)) return IconFromExeFile(handlerName);
                    IntPtr large = IntPtr.Zero;
                    IntPtr small = IntPtr.Zero;
                    try
                    {
                        int hr = SHDefExtractIconW(location, iconIndex, 0, out large, out small, (uint)(IconSize | (IconSize << 16)));
                        if (hr < 0 || large == IntPtr.Zero)
                        {
                            return IconFromExeFile(location);
                        }
                        using (Icon icon = Icon.FromHandle(large))
                        using (Bitmap bitmap = icon.ToBitmap())
                        {
                            return EncodeBitmap(bitmap);
                        }
                    }
                    finally
                    {
                        if (large != IntPtr.Zero) DestroyIcon(large);
                        if (small != IntPtr.Zero && small != large) DestroyIcon(small);
                    }
                }
                if (ext == ".png" || ext == ".bmp" || ext == ".jpg" || ext == ".jpeg")
                {
                    if (!File.Exists(location)) return null;
                    FileInfo info = new FileInfo(location);
                    if (info.Length <= 0 || info.Length > 8 * 1024 * 1024) return null;
                    using (Image image = Image.FromFile(location))
                    {
                        return EncodeBitmap(image);
                    }
                }
                return null;
            }
            catch
            {
                return null;
            }
        }

        private static string TryEnumerateFilter(
            string ext,
            int filter,
            List<Candidate> result,
            Dictionary<string, int> seen,
            ref bool defaultAssigned,
            string defaultAppId,
            string defaultProgId,
            string defaultExe)
        {
            IEnumAssocHandlers enumerator = null;
            int hr;
            try
            {
                hr = SHAssocEnumHandlers(ext, filter, out enumerator);
            }
            catch
            {
                hr = -1;
                enumerator = null;
            }
            if (hr < 0 || enumerator == null)
            {
                if (enumerator != null) ReleaseCom(enumerator);
                return "";
            }
            try
            {
                int enumerated = 0;
                while (enumerated < MaxHandlers)
                {
                    IAssocHandler handler = null;
                    uint fetched = 0;
                    int nextHr;
                    try
                    {
                        nextHr = enumerator.Next(1, out handler, out fetched);
                    }
                    catch
                    {
                        break;
                    }
                    if (nextHr != 0 || fetched != 1 || handler == null)
                    {
                        if (handler != null) ReleaseCom(handler);
                        break;
                    }
                    enumerated++;
                    try
                    {
                        string name = ReadHandlerString(handler, false);
                        string uiName = ReadHandlerString(handler, true);
                        if (name == null || uiName == null) continue;
                        // Skip stale registrations whose target executable is no longer installed
                        // (e.g. an uninstalled editor that still owns a ProgID in the registry).
                        if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && !File.Exists(name)) continue;
                        string identity = IdentityOfHandler(name);
                        if (identity.Length == 0) continue;
                        int existingIndex;
                        if (seen.TryGetValue(identity, out existingIndex))
                        {
                            if (!defaultAssigned)
                            {
                                string dupAppId = HandlerAppId(handler);
                                string dupProgId = HandlerProgId(handler);
                                if (MatchesDefault(dupAppId, dupProgId, name, defaultAppId, defaultProgId, defaultExe))
                                {
                                    result[existingIndex].IsDefault = true;
                                    defaultAssigned = true;
                                }
                            }
                            continue;
                        }
                        string appId = HandlerAppId(handler);
                        string progId = HandlerProgId(handler);
                        bool isDefault = false;
                        if (!defaultAssigned && MatchesDefault(appId, progId, name, defaultAppId, defaultProgId, defaultExe))
                        {
                            isDefault = true;
                            defaultAssigned = true;
                        }
                        string iconPath = null;
                        int iconIndex = 0;
                        try
                        {
                            string iconLocation;
                            int iconHr = handler.GetIconLocation(out iconLocation, out iconIndex);
                            if (iconHr >= 0) iconPath = iconLocation;
                        }
                        catch
                        {
                            iconPath = null;
                        }
                        Candidate candidate = new Candidate();
                        candidate.Identity = identity;
                        candidate.Id = HashId(identity);
                        candidate.Name = DisplayNameFor(uiName, name);
                        candidate.IsDefault = isDefault;
                        candidate.Kind = ClassifyHandlerKind(name, progId, appId);
                        candidate.IconDataUrl = BuildIconDataUrl(iconPath, iconIndex, name);
                        seen[identity] = result.Count;
                        result.Add(candidate);
                    }
                    finally
                    {
                        ReleaseCom(handler);
                    }
                }
                return ext;
            }
            finally
            {
                ReleaseCom(enumerator);
            }
        }

        private static List<Candidate> ListCandidates(string filePath)
        {
            List<Candidate> result = new List<Candidate>();
            string full;
            try { full = Path.GetFullPath(filePath); } catch { full = filePath; }
            string ext = Path.GetExtension(full);
            if (string.IsNullOrEmpty(ext)) return result;

            string defaultProgId;
            string defaultAppId;
            string defaultExe;
            QueryDefaultAssociation(ext, out defaultProgId, out defaultAppId, out defaultExe);

            bool defaultAssigned = false;
            Dictionary<string, int> seen = new Dictionary<string, int>(StringComparer.Ordinal);
            string firstPass = TryEnumerateFilter(ext, 1, result, seen, ref defaultAssigned, defaultAppId, defaultProgId, defaultExe);
            if (result.Count == 0 && firstPass != null)
            {
                // Recommended list can be empty; fall back to every registered handler once.
                seen.Clear();
                TryEnumerateFilter(ext, 0, result, seen, ref defaultAssigned, defaultAppId, defaultProgId, defaultExe);
            }
            if (!defaultAssigned)
            {
                for (int i = 0; i < result.Count; i++) result[i].IsDefault = false;
            }
            return result;
        }

        private static IAssocHandler FindHandler(string filePath, string appId)
        {
            string full;
            try { full = Path.GetFullPath(filePath); } catch { full = filePath; }
            string ext = Path.GetExtension(full);
            if (string.IsNullOrEmpty(ext)) return null;

            for (int pass = 0; pass < 2; pass++)
            {
                int filter = pass == 0 ? 1 : 0;
                IEnumAssocHandlers enumerator = null;
                int hr;
                try
                {
                    hr = SHAssocEnumHandlers(ext, filter, out enumerator);
                }
                catch
                {
                    hr = -1;
                    enumerator = null;
                }
                if (hr < 0 || enumerator == null)
                {
                    if (enumerator != null) ReleaseCom(enumerator);
                    continue;
                }
                int enumerated = 0;
                try
                {
                    while (enumerated < MaxHandlers)
                    {
                        IAssocHandler handler = null;
                        uint fetched = 0;
                        int nextHr;
                        try
                        {
                            nextHr = enumerator.Next(1, out handler, out fetched);
                        }
                        catch
                        {
                            break;
                        }
                        if (nextHr != 0 || fetched != 1 || handler == null)
                        {
                            if (handler != null) ReleaseCom(handler);
                            break;
                        }
                        string name = ReadHandlerString(handler, false);
                        if (name == null)
                        {
                            ReleaseCom(handler);
                            continue;
                        }
                        // Match ListCandidates' skip of stale (uninstalled) exe registrations so an
                        // item listed from the fallback pass is never unreachable in pass 1.
                        if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && !File.Exists(name))
                        {
                            ReleaseCom(handler);
                            continue;
                        }
                        enumerated++;
                        string identity = IdentityOfHandler(name);
                        if (identity.Length == 0)
                        {
                            ReleaseCom(handler);
                            continue;
                        }
                        string id = HashId(identity);
                        if (string.Equals(id, appId, StringComparison.OrdinalIgnoreCase))
                        {
                            return handler;
                        }
                        ReleaseCom(handler);
                    }
                }
                finally
                {
                    ReleaseCom(enumerator);
                }
                if (enumerated > 0) break;
            }
            return null;
        }

        private static Dictionary<string, object> OpenWithHandler(string filePath, string appId)
        {
            Dictionary<string, object> response = new Dictionary<string, object>();
            response["ok"] = false;
            if (string.IsNullOrEmpty(filePath))
            {
                response["error"] = "invalid_path";
                return response;
            }
            string full;
            try { full = Path.GetFullPath(filePath).Replace('/', '\\'); } catch { full = filePath; }
            IAssocHandler handler = FindHandler(full, appId);
            if (handler == null)
            {
                response["error"] = "application_not_available";
                return response;
            }
            IShellItem item = null;
            IDataObject dataObject = null;
            IntPtr itemPtr = IntPtr.Zero;
            try
            {
                Guid itemIid = IidIShellItem;
                int hr = SHCreateItemFromParsingName(full, IntPtr.Zero, ref itemIid, out itemPtr);
                if (hr < 0 || itemPtr == IntPtr.Zero)
                {
                    response["error"] = "shell_item_failed";
                    return response;
                }
                item = (IShellItem)Marshal.GetTypedObjectForIUnknown(itemPtr, typeof(IShellItem));
                try
                {
                    Guid handlerGuid = BhidDataObject;
                    Guid dataGuid = IidIDataObject;
                    hr = item.BindToHandler(IntPtr.Zero, ref handlerGuid, ref dataGuid, out dataObject);
                    if (hr < 0 || dataObject == null)
                    {
                        response["error"] = "data_object_failed";
                        return response;
                    }
                    int invokeHr = handler.Invoke(dataObject);
                    if (invokeHr < 0)
                    {
                        response["error"] = "shell_invoke_failed";
                        return response;
                    }
                    response["ok"] = true;
                    return response;
                }
                finally
                {
                    ReleaseCom(dataObject);
                    ReleaseCom(item);
                }
            }
            catch (Exception ex)
            {
                response["error"] = "shell_invoke_failed: " + ex.Message;
                return response;
            }
            finally
            {
                if (itemPtr != IntPtr.Zero) Marshal.Release(itemPtr);
                ReleaseCom(handler);
            }
        }

        private static int RunChoose(string filePath)
        {
            OleInitialize(IntPtr.Zero);
            try
            {
                Dictionary<string, object> response = new Dictionary<string, object>();
                string full;
                try { full = Path.GetFullPath(filePath).Replace('/', '\\'); } catch { full = filePath; }
                OPENASINFO info = new OPENASINFO();
                info.pcszFile = full;
                info.pcszClass = null;
                info.oaifInFlags = (int)OaifExec;
                int hr = SHOpenWithDialog(IntPtr.Zero, ref info);
                if (hr >= 0)
                {
                    response["ok"] = true;
                    response["cancelled"] = false;
                }
                else if (hr == unchecked((int)0x800704C7))
                {
                    response["ok"] = true;
                    response["cancelled"] = true;
                }
                else
                {
                    response["ok"] = false;
                    response["error"] = "open_with_dialog_failed";
                }
                WriteLine(response);
                return 0;
            }
            finally
            {
                OleUninitialize();
            }
        }

        private static StreamWriter stdout;
        private static JavaScriptSerializer serializer;

        private static void WriteLine(Dictionary<string, object> response)
        {
            stdout.WriteLine(serializer.Serialize(response));
            stdout.Flush();
        }

        [STAThread]
        private static int Main(string[] args)
        {
            serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = 32 * 1024 * 1024;
            stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
            stdout.AutoFlush = false;
            StreamReader stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));

            if (args.Length >= 2 && args[0] == "--choose")
            {
                return RunChoose(args[1]);
            }

            int oleResult = OleInitialize(IntPtr.Zero);
            try
            {
                string line;
                while ((line = stdin.ReadLine()) != null)
                {
                    if (line.Trim().Length == 0) continue;
                    object requestId = null;
                    Dictionary<string, object> response = new Dictionary<string, object>();
                    try
                    {
                        Dictionary<string, object> request = serializer.Deserialize<Dictionary<string, object>>(line);
                        if (request == null)
                        {
                            response["ok"] = false;
                            response["error"] = "invalid_request";
                            WriteLine(response);
                            continue;
                        }
                        if (request.ContainsKey("id")) requestId = request["id"];
                        response["id"] = requestId;
                        string cmd = request.ContainsKey("cmd") && request["cmd"] is string ? (string)request["cmd"] : "";
                        string path = request.ContainsKey("path") && request["path"] is string ? (string)request["path"] : null;
                        if (cmd == "list")
                        {
                            List<Candidate> candidates = ListCandidates(path);
                            List<Dictionary<string, object>> apps = new List<Dictionary<string, object>>();
                            for (int i = 0; i < candidates.Count; i++)
                            {
                                Candidate candidate = candidates[i];
                                Dictionary<string, object> row = new Dictionary<string, object>();
                                row["id"] = candidate.Id;
                                row["name"] = candidate.Name;
                                row["iconDataUrl"] = candidate.IconDataUrl;
                                row["isDefault"] = candidate.IsDefault;
                                row["kind"] = candidate.Kind;
                                apps.Add(row);
                            }
                            response["ok"] = true;
                            response["apps"] = apps;
                        }
                        else if (cmd == "open")
                        {
                            string appId = request.ContainsKey("appId") && request["appId"] is string ? (string)request["appId"] : null;
                            Dictionary<string, object> opened = OpenWithHandler(path, appId);
                            foreach (KeyValuePair<string, object> pair in opened) response[pair.Key] = pair.Value;
                        }
                        else
                        {
                            response["ok"] = false;
                            response["error"] = "unknown_command";
                        }
                    }
                    catch (Exception ex)
                    {
                        response["ok"] = false;
                        response["error"] = "helper_error: " + ex.Message;
                    }
                    WriteLine(response);
                }
            }
            finally
            {
                if (oleResult >= 0) OleUninitialize();
                stdout.Flush();
            }
            return 0;
        }
    }
}
