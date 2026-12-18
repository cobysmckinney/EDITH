// Windows-only STA host for the system Remote Desktop control. Its parent
// is Wingman's client area. No desktop pixels or input cross the pipe.
using System;
using System.Drawing;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public sealed class RemoteDesktop : AxHost {
    private static readonly Guid EventId = new Guid("336D5562-EFA8-482E-8CB3-C5C0FC7A7DB6");
    private RemoteDesktop() : base("A0C63C30-F08D-4AB4-907C-34905D770C7D") {}

    // IMsRdpClientNonScriptable5 inherits these setters from versions 3
    // and 4. The gaps skip unused methods in the MsTscAx type library.
    [ComImport, Guid("4F6996D5-D7B1-412C-B0FF-063718566907"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface SignIn {
        void _VtblGap1_16();
        void PromptForCredentials([MarshalAs(UnmanagedType.VariantBool)] bool value);
        [return: MarshalAs(UnmanagedType.VariantBool)] bool IsPromptRequired();
        void _VtblGap2_24();
        void AllowCredentialSaving([MarshalAs(UnmanagedType.VariantBool)] bool value);
        [return: MarshalAs(UnmanagedType.VariantBool)] bool CanSave();
        void PromptForCredsOnClient([MarshalAs(UnmanagedType.VariantBool)] bool value);
        [return: MarshalAs(UnmanagedType.VariantBool)] bool PromptsLocally();
        void _VtblGap4_14();
        void AllowPromptingForCredentials([MarshalAs(UnmanagedType.VariantBool)] bool value);
    }

    // IMsRdpExtendedSettings::put_Property takes a pointer to a VARIANT.
    [ComImport, Guid("302D8188-0052-4807-806A-362B628F9AC5"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ExtendedSettings {
        void Put([MarshalAs(UnmanagedType.BStr)] string name, [MarshalAs(UnmanagedType.Struct)] ref object value);
    }

    private static void PreferSoftwareDecoding(object client) {
        // Avoid a hardware decoder surface in the embedded child. This
        // preference is local to this control, and is not a sign-in setting.
        ExtendedSettings settings = client as ExtendedSettings;
        if (settings == null) return;
        object enabled = false;
        try { settings.Put("EnableHardwareMode", ref enabled); }
        catch (COMException) { } // Older controls may not support this optional property.
    }

    private static object Get(object target, string name) {
        return target.GetType().InvokeMember(name, BindingFlags.GetProperty, null, target, null);
    }
    private static void Set(object target, string name, object value) {
        target.GetType().InvokeMember(name, BindingFlags.SetProperty, null, target, new object[] { value });
    }
    private void Call(string method) {
        object client = GetOcx();
        client.GetType().InvokeMember(method, BindingFlags.InvokeMethod, null, client, null);
    }

    // Status lines are the only output. A parent that has gone away closes
    // the pipe; the stdin watchdog then ends this process, so a failed write
    // must not throw out of an ActiveX callback first.
    private static void Report(string line) {
        try { Console.WriteLine(line); }
        catch (System.IO.IOException) {}
        catch (ObjectDisposedException) {}
    }

    // ActiveX events can still arrive while the control is being torn down.
    private void Post(Action action) {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(action); }
        catch (InvalidOperationException) {}
    }

    // Asks the control to end a live connection. True when it was asked and
    // OnDisconnected is expected; false when there was nothing to end.
    private bool Disconnect() {
        try {
            object state = Get(GetOcx(), "Connected");
            if (state != null && Convert.ToInt32(state) == 0) return false;
        }
        catch (Exception) {} // An unknown state still asks for a disconnect.
        // Disconnect may race a rejected or ended sign-in.
        try { Call("Disconnect"); return true; }
        catch (TargetInvocationException) { return false; }
        catch (COMException) { return false; }
    }
    private void Configure(string server, int port) {
        object client = GetOcx();
        Set(client, "Server", server);
        // Negotiate once, at the first visible size. Keep the panel's 16:10
        // ratio and a usable Windows workspace even in a narrow split.
        int units = Math.Max(64, Math.Min(90, (Width + 15) / 16));
        Set(client, "DesktopWidth", units * 16);
        Set(client, "DesktopHeight", units * 10);
        Set(client, "ColorDepth", 32);
        PreferSoftwareDecoding(client);
        object settings = Get(client, "AdvancedSettings9");
        Set(settings, "RDPPort", port);
        Set(settings, "SmartSizing", true);
        Set(settings, "NetworkConnectionType", (uint)5); // WAN
        Set(settings, "PerformanceFlags", 1 | 2 | 4); // Skip wallpaper, full-window dragging and menu animations.
        Set(settings, "BitmapPersistence", 0);
        Set(settings, "overallConnectionTimeout", 120);
        Set(settings, "AuthenticationLevel", 1);
        Set(settings, "EnableCredSspSupport", true);
        Set(settings, "NegotiateSecurityLayer", true);
        Set(settings, "PublicMode", true);
        foreach (string name in new string[] {
            "EnableAutoReconnect", "RedirectClipboard", "RedirectDrives", "RedirectPrinters",
            "RedirectPorts", "RedirectDevices", "RedirectPOSDevices", "AudioCaptureRedirectionMode"
        }) {
            Set(settings, name, false);
            if (Convert.ToBoolean(Get(settings, name))) throw new InvalidOperationException();
        }
        Set(settings, "RedirectSmartCards", true);
        SignIn prompt = (SignIn)client;
        prompt.AllowPromptingForCredentials(true);
        prompt.AllowCredentialSaving(false);
        prompt.PromptForCredsOnClient(true);
        prompt.PromptForCredentials(true);
        if (!prompt.IsPromptRequired() || prompt.CanSave() || !prompt.PromptsLocally() ||
            !Convert.ToBoolean(Get(settings, "PublicMode")) ||
            !Convert.ToBoolean(Get(settings, "RedirectSmartCards")) ||
            !Convert.ToBoolean(Get(settings, "EnableCredSspSupport")) ||
            Convert.ToInt32(Get(settings, "AuthenticationLevel")) != 1)
            throw new InvalidOperationException();
        ComEventsHelper.Combine(client, EventId, 2, new Action(delegate { OnProgress("connected"); }));
        ComEventsHelper.Combine(client, EventId, 3, new Action(delegate { OnProgress("signed-in"); }));
        ComEventsHelper.Combine(client, EventId, 4, new Action<int>(delegate(int reason) {
            Report("ended " + reason);
            Post(new Action(Application.ExitThread));
        }));
    }

    private void OnProgress(string phase) {
        Report(phase);
        // Leave the ActiveX callback before asking the control to paint.
        Post(new Action(delegate {
            if (!IsDisposed && Visible) RedrawDisplay();
        }));
    }

    private void RedrawDisplay() {
        // A paint alone can reuse a blank backing surface. Resize the
        // docked ActiveX child inside the panel, then restore it before
        // painting. Smart sizing keeps the remote resolution unchanged.
        Control panel = Parent;
        if (panel == null || !Visible) return;
        Padding previous = panel.Padding;
        try { panel.Padding = new Padding(0, 0, 1, 1); }
        finally { panel.Padding = previous; }
        Refresh();
    }

    private void CheckDisplay() {
        object client = GetOcx();
        object settings = Get(client, "AdvancedSettings9");
        int width = Convert.ToInt32(Get(client, "DesktopWidth"));
        int height = Convert.ToInt32(Get(client, "DesktopHeight"));
        if (width < 1024 || width > 1440 || width * 10 != height * 16 ||
            !Convert.ToBoolean(Get(settings, "SmartSizing")) ||
            Convert.ToInt32(Get(settings, "overallConnectionTimeout")) != 120 ||
            Convert.ToInt32(Get(settings, "PerformanceFlags")) != 7 ||
            Convert.ToBoolean(Get(settings, "BitmapPersistence")))
            throw new InvalidOperationException();
    }

    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern IntPtr GetParent(IntPtr child);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr child);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr child, IntPtr after, int x, int y, int w, int h, uint flags);

    private sealed class Surface : Form {
        private readonly IntPtr owner;
        public Surface(IntPtr parent) {
            owner = parent;
            TopLevel = false;
            FormBorderStyle = FormBorderStyle.None;
            AutoScaleMode = AutoScaleMode.None;
            ShowInTaskbar = false;
        }
        protected override CreateParams CreateParams {
            get {
                CreateParams cp = base.CreateParams;
                cp.Parent = owner;
                return cp;
            }
        }
    }

    // Offline checks use a hidden form or the test Electron window. Neither connects.
    public static void Run(long parent, string server, int port, bool test) {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        using (Form fixture = test && parent == 0 ? new Form() : null) {
            IntPtr hwnd = fixture != null ? fixture.Handle : new IntPtr(parent);
            using (Surface surface = new Surface(hwnd))
            using (RemoteDesktop desktop = new RemoteDesktop()) {
                desktop.Dock = DockStyle.Fill;
                surface.Controls.Add(desktop);
                if (hwnd == IntPtr.Zero || GetParent(surface.Handle) != hwnd) throw new InvalidOperationException();
                if (fixture != null) {
                    surface.SetBounds(0, 0, 640, 400);
                    surface.Show();
                    desktop.Configure(server, port);
                    desktop.CheckDisplay();
                }
                Report("ready");
                if (fixture != null) return;
                bool started = false;
                var input = new System.Collections.Concurrent.ConcurrentQueue<string>();
                var reader = new System.Threading.Thread(new System.Threading.ThreadStart(delegate {
                    string command;
                    while ((command = Console.ReadLine()) != null) input.Enqueue(command);
                    input.Enqueue("stop");
                    // If the parent disappears during a modal Windows prompt,
                    // the UI thread may never run its next timer tick.
                    System.Threading.Thread.Sleep(2000);
                    Environment.Exit(0);
                }));
                reader.IsBackground = true;
                reader.Start();
                using (Timer grace = new Timer())
                using (Timer timer = new Timer()) {
                    timer.Interval = 40;
                    timer.Tick += delegate {
                        string message;
                        if (!input.TryDequeue(out message)) return;
                        // Don't replay stale positions after a resize or a modal prompt.
                        string newer;
                        while (message != "stop" && input.TryDequeue(out newer)) message = newer;
                        if (message == "stop") {
                            timer.Stop();
                            // The user may already be looking at another chat.
                            surface.Hide();
                            if (started && !test && desktop.Disconnect()) {
                                // Let the control close the connection before it is
                                // disposed; OnDisconnected leaves the loop. Wingman
                                // ends this process if neither arrives in time.
                                grace.Interval = 1000;
                                grace.Tick += delegate { grace.Stop(); Application.ExitThread(); };
                                grace.Start();
                            } else Application.ExitThread();
                            return;
                        }
                        if (message == "hide") {
                            surface.Hide();
                            if (test) Report("hidden");
                            return;
                        }
                        string[] box = message.Split(' ');
                        int x, y, width, height;
                        // Wingman sends whole pixels; ignore anything else
                        // rather than end a live session over one message.
                        if (box.Length != 4 || !int.TryParse(box[0], out x) || !int.TryParse(box[1], out y) ||
                            !int.TryParse(box[2], out width) || !int.TryParse(box[3], out height) ||
                            x < 0 || y < 0 || width <= 0 || height <= 0) return;
                        bool first = !started;
                        bool redraw = started && (!surface.Visible || (desktop.Width == width && desktop.Height == height));
                        if (first) {
                            // ActiveX initialization can pump messages. Do not
                            // re-enter setup on a second queued rectangle.
                            timer.Stop();
                            if (!test) Report("preparing");
                        }
                        if (!SetWindowPos(surface.Handle, IntPtr.Zero, x, y, width, height, 0x10)) throw new InvalidOperationException();
                        // Give ActiveX a visible, full-size surface for its first paint.
                        surface.Show();
                        if (first) {
                            desktop.Configure(server, port);
                            started = true;
                            timer.Start();
                        }
                        if (redraw) desktop.RedrawDisplay();
                        else surface.Refresh();
                        if (test) {
                            if (desktop.Width != width || desktop.Height != height ||
                                (IsWindowVisible(hwnd) && !IsWindowVisible(desktop.Handle)))
                                throw new InvalidOperationException();
                            desktop.CheckDisplay();
                            Report((redraw ? "redrawn " : "positioned ") +
                                Get(desktop.GetOcx(), "DesktopWidth") + " " + Get(desktop.GetOcx(), "DesktopHeight"));
                            return;
                        }
                        if (first) {
                            Report("connecting");
                            desktop.Call("Connect");
                        }
                    };
                    timer.Start();
                    Application.Run();
                }
            }
        }
    }
}
