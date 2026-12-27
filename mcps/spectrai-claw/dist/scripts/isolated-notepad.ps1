# Windows PowerShell 5.1. One disposable classic editor, never an existing HWND or a file.
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class ScratchPad {
    readonly string DesktopName = "ClawScratch_" + Guid.NewGuid().ToString("N");
    IntPtr Job, desktop;
    ProcessInfo child;
    volatile bool stop;
    public bool ok, isolated, cleaned;
    public string code;
    public int verified, samples, pid;
    public long elapsedMs;
    public int[] bounds;
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct StartupInfoEx {
        public int cb;
        public string reserved, desktop, title;
        public int x, y, width, height, cols, rows, fill, flags;
        public short show, reservedSize;
        public IntPtr reserved2, stdin, stdout, stderr, attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long perProcess, perJob;
        public uint flags;
        public IntPtr min, max;
        public uint processLimit;
        public IntPtr affinity;
        public uint priority, scheduling;
        public long io1, io2, io3, io4, io5, io6;
        public IntPtr processMem, jobMem, processPeak, jobPeak;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long user, kernel, periodUser, periodKernel;
        public uint pageFaults, total, active, terminated;
    }
    const string K = "kernel32.dll", U = "user32.dll";
    [DllImport(U)] public static extern int GetSystemMetrics(int index);
    [DllImport(U, SetLastError=true)] static extern IntPtr GetProcessWindowStation();
    [DllImport(U, SetLastError=true)] static extern IntPtr GetThreadDesktop(uint tid);
    [DllImport(K)] static extern uint GetCurrentThreadId();
    [DllImport(U, SetLastError=true)] static extern IntPtr OpenInputDesktop(int flags, bool inherit, int access);
    [DllImport(U, CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr OpenDesktop(string name, int flags, bool inherit, int access);
    [DllImport(U, CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, int access, IntPtr security);
    [DllImport(U, CharSet=CharSet.Unicode, SetLastError=true)] static extern bool GetUserObjectInformation(IntPtr obj, int kind, StringBuilder data, int size, out int needed);
    [DllImport(U, SetLastError=true)] static extern bool CloseDesktop(IntPtr handle);
    [DllImport(K, CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr sa, string name);
    [DllImport(K, SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits data, int size);
    [DllImport(K, SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting data, int size, IntPtr written);
    [DllImport(K, SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, int exit);
    [DllImport(K, SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport(K, SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport(K, SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport(K, SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, ref IntPtr value, IntPtr size, IntPtr previous, IntPtr length);
    [DllImport(K)] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport(K, CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string program, StringBuilder args, IntPtr psa, IntPtr tsa, bool inherit, int flags, IntPtr env, string cwd, ref StartupInfoEx info, out ProcessInfo child);
    [DllImport(K, SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport(K, SetLastError=true)] static extern bool TerminateProcess(IntPtr process, int code);
    [DllImport(K, SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);


    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int left, top, right, bottom; }
    [DllImport(U)] static extern bool GetWindowRect(IntPtr h, out Rect rect);
    [StructLayout(LayoutKind.Sequential)]
    struct Monitor { public int size; public Rect area, work; public int flags; }
    [DllImport(U)] static extern IntPtr MonitorFromWindow(IntPtr h, int fallback);
    [DllImport(U)] static extern bool GetMonitorInfo(IntPtr monitor, ref Monitor info);
    [DllImport(U)] static extern bool SetThreadDesktop(IntPtr h);
    [DllImport(U)] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport(U)] static extern IntPtr GetForegroundWindow();
    [DllImport(U)] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport(U)] static extern bool IsWindowVisible(IntPtr h);
    [DllImport(U)] static extern IntPtr GetParent(IntPtr h);
    [DllImport(U)] static extern int GetWindowLong(IntPtr h, int index);
    [DllImport(U, CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport(U, CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, int msg, IntPtr wp, string text, int flags, int timeout, out UIntPtr reply);
    [DllImport(U, CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, int msg, IntPtr wp, StringBuilder text, int flags, int timeout, out UIntPtr reply);
    [DllImport(U)] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);

    static void Check(bool pass, string failure) {
        if (!pass) throw new InvalidOperationException(failure);
    }
    static string Name(IntPtr handle) {
        int size;
        var buffer = new StringBuilder(256);
        Check(handle != IntPtr.Zero && GetUserObjectInformation(handle, 2, buffer, 512, out size), "DESKTOP_UNKNOWN");
        return buffer.ToString();
    }

    static void Input() {
        var input = OpenInputDesktop(0, false, 1);
        try { Check(Name(input) == "Default", "INPUT_CHANGED"); }
        finally { if (input != IntPtr.Zero) CloseDesktop(input); }
    }

    void Sample() {
        Input();
        int fgPid;
        Check(GetWindowThreadProcessId(GetForegroundWindow(), out fgPid) != 0 && fgPid > 0 &&
              fgPid != child.pid, "FOREGROUND_UNVERIFIED");
        samples++;
    }

    void Launch(string image, int x, int y) {
        Job = CreateJobObject(IntPtr.Zero, null);
        var limits = new Limits { flags = 0x2008, processLimit = 1 }; // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS
        Check(Job != IntPtr.Zero && SetInformationJobObject(Job, 9, ref limits, Marshal.SizeOf(limits)), "JOB_FAILED");
        var info = new StartupInfoEx { desktop = @"WinSta0\" + DesktopName, flags = 7, show = 4, x = x, y = y, width = 800, height = 520 };
        info.cb = Marshal.SizeOf(info);
        var size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        Check(size != IntPtr.Zero, "ATTRIBUTE_SIZE");
        var job = Job;
        var initialized = false;
        try {
            info.attributes = Marshal.AllocHGlobal(size);
            initialized = InitializeProcThreadAttributeList(info.attributes, 1, 0, ref size);
            Check(initialized, "ATTRIBUTE_INIT");
            // PROC_THREAD_ATTRIBUTE_JOB_LIST assigns atomically even if the parent dies during CreateProcess.
            Check(UpdateProcThreadAttribute(info.attributes, 0, new IntPtr(0x2000d), ref job, new IntPtr(IntPtr.Size),
                IntPtr.Zero, IntPtr.Zero), "JOB_BINDING");
            // Explicit image + hidden desktop, no inherited handles, no arguments. Suspended until owned.
            var cmd = new StringBuilder("\"" + image + "\"");
            Check(CreateProcess(image, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x80004, IntPtr.Zero, Environment.SystemDirectory, ref info, out child), "CREATE_FAILED");
            bool member;
            if (!IsProcessInJob(child.process, Job, out member) || !member) {
                Check(TerminateProcess(child.process, 1), "UNVERIFIED_CHILD");
                throw new InvalidOperationException("UNVERIFIED_CHILD");
            }
        } finally {
            if (initialized) DeleteProcThreadAttributeList(info.attributes);
            Marshal.FreeHGlobal(info.attributes);
        }
    }

    delegate bool EnumProc(IntPtr hwnd, IntPtr param);
    [DllImport(U)] static extern bool EnumDesktopWindows(IntPtr h, EnumProc callback, IntPtr param);
    // Query our HDESK: GetThreadDesktop on the editor's foreign thread is not reliable.
    bool OnScratchDesktop(IntPtr root) {
        bool found = false;
        return Name(GetThreadDesktop(GetCurrentThreadId())) == DesktopName &&
               EnumDesktopWindows(desktop, (w, unused) => { if (w == root) found = true; return true; }, IntPtr.Zero) && found;
    }

    void Owned(IntPtr root, IntPtr edit) {
        Input();
        int p, q;
        Check(!stop && WaitForSingleObject(child.process, 0) == 258 &&
              GetWindowThreadProcessId(root, out p) == child.tid && p == child.pid &&
              GetWindowThreadProcessId(edit, out q) == child.tid && q == child.pid &&
              OnScratchDesktop(root) &&
              GetParent(edit) == root && (GetWindowLong(edit, -16) & 0x40000020) == 0x40000000 &&
              FindWindowEx(IntPtr.Zero, IntPtr.Zero, "Notepad", null) == root &&
              FindWindowEx(root, IntPtr.Zero, "Edit", null) == edit, "TARGET_NOT_OWNED");
    }

    static void Verify(IntPtr edit, string expected) {
        UIntPtr length;
        var text = new StringBuilder("!", 8194); // A clear must overwrite the sentinel.
        Check(SendMessageTimeout(edit, 0xD, new IntPtr(text.Capacity), text, 0x22, 600, out length) != IntPtr.Zero &&
              length.ToUInt64() == (ulong)expected.Length && text.ToString() == expected, "READBACK_MISMATCH");
    }

    void Placement(IntPtr root, int x, int y) {
        Rect r;
        var info = new Monitor { size = Marshal.SizeOf(typeof(Monitor)) };
        Check(GetMonitorInfo(MonitorFromWindow(root, 0), ref info) && (info.flags & 1) == 0 &&
              info.work.left + 32 == x && info.work.top + 32 == y, "SECONDARY_CHANGED");
        Check(GetWindowRect(root, out r), "PLACEMENT_UNKNOWN");
        bounds = new [] {r.left, r.top, r.right, r.bottom};
        // System-DPI-aware Notepad can resize itself on a mixed-DPI desktop.
        Check(r.left >= info.work.left && r.top >= info.work.top && r.right > r.left && r.bottom > r.top &&
              r.right <= info.work.right && r.bottom <= info.work.bottom, "PLACEMENT_UNKNOWN");
    }

    void Edit(string image, int x, int y, string[] values) {
        Check(SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero, "DPI_UNKNOWN");
        var probe = OpenDesktop(DesktopName, 0, false, 1);
        if (probe != IntPtr.Zero) { CloseDesktop(probe); throw new InvalidOperationException("DESKTOP_EXISTS"); }
        Check(Marshal.GetLastWin32Error() == 2, "DESKTOP_PROBE");
        desktop = CreateDesktop(DesktopName, IntPtr.Zero, IntPtr.Zero, 0, 0xc3, IntPtr.Zero);
        Check(desktop != IntPtr.Zero && SetThreadDesktop(desktop) &&
              Name(GetThreadDesktop(GetCurrentThreadId())) == DesktopName, "ISOLATION_FAILED");
        Input();
        Launch(image, x, y);
        pid = child.pid;
        Input();
        Check(!stop && ResumeThread(child.thread) == 1, "START_FAILED");
        var wait = Stopwatch.StartNew();
        IntPtr root, edit;
        while (true) {
            Check(!stop && wait.ElapsedMilliseconds < 4000 && WaitForSingleObject(child.process, 0) == 258, "EDITOR_NOT_READY");
            root = FindWindowEx(IntPtr.Zero, IntPtr.Zero, "Notepad", null);
            edit = root == IntPtr.Zero ? IntPtr.Zero : FindWindowEx(root, IntPtr.Zero, "Edit", null);
            if (edit != IntPtr.Zero && IsWindowVisible(root) && IsWindowVisible(edit)) break;
            Thread.Sleep(20);
        }
        Owned(root, edit);
        Check(SetWindowPos(root, IntPtr.Zero, x, y, 800, 520, 0x14), "PLACEMENT_FAILED");
        Placement(root, x, y);
        Verify(edit, "");
        isolated = true;
        foreach (var text in values) {
            Owned(root, edit);
            Placement(root, x, y);
            UIntPtr sent;
            Check(SendMessageTimeout(edit, 0xC, IntPtr.Zero, text, 0x22, 600, out sent) != IntPtr.Zero &&
                  sent.ToUInt64() == 1, "WRITE_UNVERIFIED");
            Owned(root, edit);
            Verify(edit, text);
            Placement(root, x, y);
            verified++;
        }
    }

    void Clean() {
        var good = true;
        if (child.process != IntPtr.Zero) {
            Accounting state;
            good = TerminateJobObject(Job, 1) && WaitForSingleObject(child.process, 2000) == 0 &&
                   QueryInformationJobObject(Job, 1, out state, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero) && state.active == 0;
        }
        if (child.thread != IntPtr.Zero) good &= CloseHandle(child.thread);
        if (child.process != IntPtr.Zero) good &= CloseHandle(child.process);
        if (Job != IntPtr.Zero) good &= CloseHandle(Job);
        if (desktop != IntPtr.Zero) good &= CloseDesktop(desktop);
        cleaned = good;
    }

    public void Run(string[] inputs, int x, int y) {
        var timer = Stopwatch.StartNew();
        try {
            var os = Environment.OSVersion.Version;
            string image = Path.Combine(Environment.SystemDirectory, "notepad.exe");
            var v = FileVersionInfo.GetVersionInfo(image);
            Check(Environment.Is64BitProcess && os.Major == 10 && os.Build >= 19041 && os.Build < 22000 &&
                  v.FileMajorPart == 10 && v.FileBuildPart == 19041 && v.CompanyName == "Microsoft Corporation" &&
                  (File.GetAttributes(image) & FileAttributes.ReparsePoint) == 0, "UNSUPPORTED_EDITOR");
            Check(Name(GetProcessWindowStation()) == "WinSta0" && Name(GetThreadDesktop(GetCurrentThreadId())) == "Default" &&
                  GetSystemMetrics(80) > 1, "INTERACTIVE_SECONDARY_REQUIRED");
            Check(inputs.Length > 0 && inputs.Length <= 8, "INVALID_ARGS");
            var values = Array.ConvertAll(inputs, value => Encoding.Unicode.GetString(Convert.FromBase64String(value)));
            foreach (var s in values) Check(s.Length <= 8192 && s.IndexOf('\0') < 0, "INVALID_ARGS");
            Sample();
            Exception fault = null;
            var worker = new Thread(() => {
                try { Edit(image, x, y, values); }
                catch (Exception ex) { fault = ex; }
            });
            worker.Start();
            try { while (!worker.Join(15)) Sample(); }
            finally { stop = true; worker.Join(); }
            Sample();
            if (fault != null) throw fault;
        } catch (InvalidOperationException e) { code = e.Message; }
          catch { code = "ISOLATED_WORKER_FAILED"; }
        finally { Clean(); elapsedMs = timer.ElapsedMilliseconds; }
        if (!cleaned && code == null) code = "CLEANUP_UNVERIFIED";
        ok = code == null && isolated && verified == inputs.Length && cleaned;
    }

    public static bool SetDpi() { return SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero; }
}
'@
Add-Type -TypeDefinition $source
Add-Type -AssemblyName System.Windows.Forms
if (-not [ScratchPad]::SetDpi()) { throw 'DPI_UNKNOWN' }
$screen = [Windows.Forms.Screen]::AllScreens | Where-Object { -not $_.Primary -and $_.WorkingArea.Width -ge 864 -and $_.WorkingArea.Height -ge 584 } | Sort-Object DeviceName | Select-Object -First 1
if (-not $screen) {
    [Console]::WriteLine('{"ok":false,"code":"SECONDARY_REQUIRED","cleaned":true}')
    exit 0
}
$values = [string[]]([Console]::In.ReadToEnd() | ConvertFrom-Json)
$run = New-Object ScratchPad
$run.Run($values, $screen.WorkingArea.Left + 32, $screen.WorkingArea.Top + 32)
[Console]::WriteLine(($run | ConvertTo-Json -Compress))
