using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.Cryptography;
using System.Text;
using EnvDTE;
using Microsoft.VisualStudio.Shell.Interop;
using OleProvider = Microsoft.VisualStudio.OLE.Interop.IServiceProvider;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        // Use the same interop library the installed editor supplies.
        // open은 6번째 인수가 편집기 경로이고 뒤에 'reuse'가 붙을 수 있다. probe는 마지막 인수가 편집기 경로다.
        string ide = args.Length >= 6 && args[0] == "open" ? args[5] : args[args.Length - 1];
        string ideDirectory = Path.GetDirectoryName(ide);
        AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs evt)
        {
            if (new AssemblyName(evt.Name).Name != "Microsoft.VisualStudio.Interop")
                return null;
            return Assembly.LoadFrom(Path.Combine(ideDirectory, "PublicAssemblies", "Microsoft.VisualStudio.Interop.dll"));
        };
        return ChangeViewerIde.Run(args);
    }
}

// Bind by full solution path. GetActiveObject can return a different user's project.
internal static class ChangeViewerIde
{
    [DllImport("ole32.dll")]
    private static extern int GetRunningObjectTable(int reserved, out IRunningObjectTable table);
    [DllImport("ole32.dll")]
    private static extern int CreateBindCtx(int reserved, out IBindCtx context);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int cb;
        public IntPtr reserved, desktop, title;
        public uint x, y, width, height, columns, rows, fill, flags;
        public ushort show, reservedSize;
        public IntPtr reservedData, input, output, error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr process, thread;
        public uint pid, tid;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder command,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags,
        IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo info);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static void StartSolution(string exe, string solution)
    {
        // The editor outlives this command. Inheriting its response pipe would keep the HTTP request pending.
        var startup = new StartupInfo { cb = Marshal.SizeOf(typeof(StartupInfo)) };
        var args = new StringBuilder("\"" + exe + "\" \"" + solution + "\"");
        ProcessInfo info;
        if (!CreateProcessW(exe, args, IntPtr.Zero, IntPtr.Zero, false, 0,
                            IntPtr.Zero, Path.GetDirectoryName(solution), ref startup, out info))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        CloseHandle(info.thread);
        CloseHandle(info.process);
    }

    private static bool SamePath(string a, string b)
    {
        return !String.IsNullOrEmpty(a) && String.Equals(Path.GetFullPath(a), Path.GetFullPath(b),
                                                        StringComparison.OrdinalIgnoreCase);
    }

    private static DTE FindSolution(string solution)
    {
        IRunningObjectTable table;
        IBindCtx context;
        Marshal.ThrowExceptionForHR(GetRunningObjectTable(0, out table));
        Marshal.ThrowExceptionForHR(CreateBindCtx(0, out context));
        IEnumMoniker enumerator;
        table.EnumRunning(out enumerator);
        IMoniker[] current = new IMoniker[1];
        Exception inaccessible = null;
        while (enumerator.Next(1, current, IntPtr.Zero) == 0)
        {
            string name;
            try { current[0].GetDisplayName(context, null, out name); }
            catch (UnauthorizedAccessException) { continue; }
            if (!name.StartsWith("!VisualStudio.DTE.", StringComparison.OrdinalIgnoreCase))
                continue;
            try
            {
                object value;
                table.GetObject(current[0], out value);
                DTE dte = (DTE)value;
                Solution currentSolution = dte.Solution;
                if (currentSolution != null && SamePath(currentSolution.FullName, solution))
                    return dte;
            }
            catch (COMException e) { inaccessible = e; }
            catch (UnauthorizedAccessException e) { inaccessible = e; }
        }
        if (inaccessible != null)
            throw new InvalidOperationException("실행 중인 Visual Studio의 솔루션을 확인할 수 없습니다. " +
                                                inaccessible.Message, inaccessible);
        return null;
    }

    private static string BufferHash(Document doc)
    {
        TextDocument text = doc.Object("TextDocument") as TextDocument;
        if (text == null || text.StartPoint == null || text.EndPoint == null)
            throw new InvalidOperationException("편집기의 텍스트 버퍼를 읽을 수 없습니다.");
        EditPoint start = text.StartPoint.CreateEditPoint();
        if (start == null)
            throw new InvalidOperationException("편집기에서 문서의 시작 위치를 읽을 수 없습니다.");
        string content = start.GetText(text.EndPoint);
        byte[] bytes = Encoding.UTF8.GetBytes(content.Replace("\r\n", "\n").TrimEnd('\n'));
        using (SHA256 hash = SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    private static Document OpenTextEditor(DTE dte, string file)
    {
        // The project's C++ editor understands its own source and header item types.
        switch (Path.GetExtension(file).ToLowerInvariant())
        {
            case ".c": case ".cc": case ".cpp": case ".cxx":
            case ".h": case ".hh": case ".hpp": case ".hxx": case ".inl":
                ProjectItem item = dte.Solution.FindProjectItem(file);
                if (item != null)
                {
                    Window source = item.Open(EnvDTE.Constants.vsViewKindCode);
                    if (source != null && source.Document != null)
                        return source.Document;
                }
                break;
        }
        // A logical text view alone can delegate to the Windows file association.
        // Select the built-in editor factory explicitly for every type of source.
        var provider = (OleProvider)dte;
        Guid service = typeof(SVsUIShellOpenDocument).GUID;
        Guid iid = typeof(IVsUIShellOpenDocument).GUID;
        IntPtr pointer;
        Marshal.ThrowExceptionForHR(provider.QueryService(ref service, ref iid, out pointer));
        IVsUIShellOpenDocument shell;
        try { shell = (IVsUIShellOpenDocument)Marshal.GetObjectForIUnknown(pointer); }
        finally { Marshal.Release(pointer); }
        Guid editor = new Guid("8B382828-6202-11d1-8870-0000F87579D2");
        Guid view = Guid.Empty; // primary view of the selected text editor
        OleProvider context;
        IVsUIHierarchy hierarchy;
        uint itemId;
        IVsWindowFrame frame;
        uint flags = (uint)(__VSSPECIFICEDITORFLAGS.VSSPECIFICEDITOR_DoOpen | __VSSPECIFICEDITORFLAGS.VSSPECIFICEDITOR_UseEditor);
        Marshal.ThrowExceptionForHR(shell.OpenDocumentViaProjectWithSpecific(file, flags, ref editor, String.Empty, ref view,
                                                                             out context, out hierarchy, out itemId, out frame));
        if (frame == null)
            throw new InvalidOperationException("Visual Studio가 소스 편집기 창을 반환하지 않았습니다.");
        Marshal.ThrowExceptionForHR(frame.Show());
        return dte.ActiveDocument;
    }

    internal static int Run(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        string operation = "솔루션 확인";
        try
        {
            string solution = args[1];
            DTE dte = FindSolution(solution);
            if (args[0] == "probe")
            {
                Console.WriteLine(dte == null ? "absent" : "present");
                return 0;
            }
            if ((args.Length != 6 && args.Length != 7) || args[0] != "open" || (args.Length == 7 && args[6] != "reuse"))
                throw new ArgumentException("잘못된 편집기 요청입니다.");
            bool reused = dte != null;
            if (!reused && args.Length == 7)
            {
                // 같은 솔루션의 Visual Studio 창이 이미 있다. 연결하지 못해도 새 창을 띄우지 않는다.
                throw new InvalidOperationException("이미 열린 Visual Studio에 연결할 수 없어 새 창을 띄우지 않았습니다. " +
                    "Visual Studio와 ChangeViewer의 실행 권한(관리자/일반)이 같은지 확인하세요.");
            }
            if (!reused)
            {
                StartSolution(args[5], solution);
                var watch = Stopwatch.StartNew();
                while (dte == null && watch.Elapsed.TotalSeconds < 70)
                {
                    System.Threading.Thread.Sleep(500);
                    dte = FindSolution(solution);
                }
                if (dte == null)
                    throw new InvalidOperationException("솔루션이 열리기를 기다렸으나 Visual Studio가 응답하지 않았습니다.");
            }
            string file = args[2];
            int line = Int32.Parse(args[3]);
            if (!SamePath(dte.Solution.FullName, solution))
                throw new InvalidOperationException("선택한 Visual Studio 창의 솔루션이 바뀌었습니다.");
            operation = "파일 열기";
            Document doc = OpenTextEditor(dte, file);
            operation = "열린 문서 확인";
            if (doc == null)
                throw new InvalidOperationException("Visual Studio가 파일의 문서 개체를 반환하지 않았습니다.");
            operation = "편집기의 코드 대조";
            if (!SamePath(doc.FullName, file) || BufferHash(doc) != args[4])
                throw new InvalidOperationException("편집기의 코드와 확인한 파일이 다릅니다. 보관된 변경 줄을 확인하세요.");
            operation = "줄 이동";
            TextSelection selection = doc.Selection as TextSelection;
            if (selection == null)
                throw new InvalidOperationException("이 문서에서 텍스트 커서 위치를 읽을 수 없습니다.");
            selection.MoveToLineAndOffset(line, 1, false);
            if (selection.ActivePoint.Line != line || !SamePath(dte.Solution.FullName, solution))
                throw new InvalidOperationException("편집기에서 요청한 위치를 확인할 수 없습니다.");
            operation = "편집기 창 표시";
            doc.Activate();
            dte.MainWindow.Activate();
            Console.WriteLine(reused ? "reused" : "started");
            return 0;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine(operation + " 중 " + e.Message);
            return 1;
        }
    }
}
