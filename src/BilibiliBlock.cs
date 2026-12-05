using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [STAThread]
    private static void Main()
    {
        try { SetProcessDPIAware(); }
        catch (Exception) { }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new MainForm());
    }
}

internal sealed class MainForm : Form
{
    private const string HomeUrl = "https://www.bilibili.com/";
    private const string AppTitle = "B站屏蔽助手 v1.0.0";
    private const string DataFolderName = "BilibiliBlock";

    private WebView2 webView;
    private ToolStrip toolbar;
    private ToolStripButton backButton;
    private ToolStripButton forwardButton;
    private ToolStripButton reloadButton;
    private ToolStripButton homeButton;

    private readonly string presetScript;
    private readonly string filterScript;

    private bool initialized;
    private FormWindowState previousWindowState;
    private FormBorderStyle previousBorderStyle;
    private bool previousToolbarVisible;

    public MainForm()
    {
        Text = AppTitle;
        StartPosition = FormStartPosition.CenterScreen;
        WindowState = FormWindowState.Maximized;
        MinimumSize = new Size(900, 600);

        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
        catch (Exception) { }

        presetScript = ReadResource("preset.js");
        filterScript = ReadResource("bilibili-blocker.user.js");

        BuildUi();
    }

    private static string ReadResource(string name)
    {
        Assembly assembly = Assembly.GetExecutingAssembly();
        using (Stream stream = assembly.GetManifestResourceStream(name))
        {
            if (stream == null) throw new InvalidOperationException("Missing resource: " + name);
            using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
            {
                return reader.ReadToEnd();
            }
        }
    }

    private void BuildUi()
    {
        webView = new WebView2();
        webView.Dock = DockStyle.Fill;
        webView.Margin = Padding.Empty;

        toolbar = new ToolStrip();
        toolbar.GripStyle = ToolStripGripStyle.Hidden;
        toolbar.Dock = DockStyle.Fill;
        toolbar.AutoSize = true;
        toolbar.Padding = new Padding(8, 4, 8, 4);
        toolbar.Margin = Padding.Empty;
        toolbar.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular, GraphicsUnit.Point);
        toolbar.RenderMode = ToolStripRenderMode.System;

        backButton = CreateToolButton("← 后退");
        forwardButton = CreateToolButton("前进 →");
        reloadButton = CreateToolButton("刷新");
        homeButton = CreateToolButton("首页");

        backButton.Click += delegate { GoBack(); };
        forwardButton.Click += delegate { GoForward(); };
        reloadButton.Click += delegate { ReloadPage(); };
        homeButton.Click += delegate { GoHome(); };

        toolbar.Items.Add(backButton);
        toolbar.Items.Add(forwardButton);
        toolbar.Items.Add(new ToolStripSeparator());
        toolbar.Items.Add(reloadButton);
        toolbar.Items.Add(homeButton);

        TableLayoutPanel layout = new TableLayoutPanel();
        layout.Dock = DockStyle.Fill;
        layout.ColumnCount = 1;
        layout.RowCount = 2;
        layout.Margin = Padding.Empty;
        layout.Padding = Padding.Empty;
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        layout.Controls.Add(toolbar, 0, 0);
        layout.Controls.Add(webView, 0, 1);
        Controls.Add(layout);

        KeyPreview = true;
        UpdateToolbar();
    }

    private ToolStripButton CreateToolButton(string text)
    {
        ToolStripButton button = new ToolStripButton(text);
        button.DisplayStyle = ToolStripItemDisplayStyle.Text;
        button.AutoSize = true;
        return button;
    }

    protected override async void OnLoad(EventArgs e)
    {
        base.OnLoad(e);

        try
        {
            string dataFolder = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                DataFolderName,
                "WebView2");
            Directory.CreateDirectory(dataFolder);

            CoreWebView2Environment environment = await CoreWebView2Environment.CreateAsync(null, dataFolder, null);
            await webView.EnsureCoreWebView2Async(environment);

            webView.CoreWebView2.Settings.UserAgent =
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0";
            webView.CoreWebView2.Settings.AreDevToolsEnabled = true;
            webView.CoreWebView2.Settings.AreDefaultScriptDialogsEnabled = true;
            webView.CoreWebView2.Settings.IsStatusBarEnabled = false;

            webView.CoreWebView2.NavigationCompleted += OnNavigationCompleted;
            webView.CoreWebView2.NewWindowRequested += OnNewWindowRequested;
            webView.CoreWebView2.DocumentTitleChanged += OnDocumentTitleChanged;
            webView.CoreWebView2.SourceChanged += OnSourceChanged;
            webView.CoreWebView2.HistoryChanged += OnHistoryChanged;
            webView.CoreWebView2.ContainsFullScreenElementChanged += delegate(object sender, object args)
            {
                OnFullScreenChanged();
            };

            initialized = true;
            UpdateToolbar();
            webView.CoreWebView2.Navigate(HomeUrl);
        }
        catch (Exception ex)
        {
            MessageBox.Show(
                "无法启动内置浏览器。\n\n请确认电脑已安装 Microsoft Edge WebView2 Runtime。\n\n" + ex.Message,
                AppTitle,
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            Close();
        }
    }

    private async void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        UpdateToolbar();
        if (!e.IsSuccess || webView.CoreWebView2 == null) return;

        try
        {
            string script = presetScript + "\n" + filterScript;
            await webView.CoreWebView2.ExecuteScriptAsync(script);
        }
        catch (Exception ex)
        {
            Debug.WriteLine("Inject failed: " + ex);
        }
    }

    private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;

        if (IsBilibiliUri(e.Uri))
        {
            if (initialized && webView.CoreWebView2 != null) webView.CoreWebView2.Navigate(e.Uri);
        }
        else
        {
            OpenExternal(e.Uri);
        }
    }

    private static bool IsBilibiliUri(string value)
    {
        Uri uri;
        if (!Uri.TryCreate(value, UriKind.Absolute, out uri)) return false;

        string host = uri.Host.ToLowerInvariant();
        return host == "bilibili.com" || host.EndsWith(".bilibili.com") ||
               host == "b23.tv" || host.EndsWith(".b23.tv");
    }

    private static void OpenExternal(string value)
    {
        try
        {
            Process.Start(new ProcessStartInfo(value) { UseShellExecute = true });
        }
        catch (Exception) { }
    }

    private void OnDocumentTitleChanged(object sender, object e)
    {
        string title = webView.CoreWebView2 != null ? webView.CoreWebView2.DocumentTitle : "";
        Text = String.IsNullOrEmpty(title) ? AppTitle : title + " - " + AppTitle;
    }

    private void OnSourceChanged(object sender, CoreWebView2SourceChangedEventArgs e) { UpdateToolbar(); }
    private void OnHistoryChanged(object sender, object e) { UpdateToolbar(); }

    private void OnFullScreenChanged()
    {
        if (webView.CoreWebView2 == null) return;

        if (webView.CoreWebView2.ContainsFullScreenElement)
        {
            previousWindowState = WindowState;
            previousBorderStyle = FormBorderStyle;
            previousToolbarVisible = toolbar.Visible;
            toolbar.Visible = false;
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Maximized;
        }
        else
        {
            FormBorderStyle = previousBorderStyle;
            WindowState = previousWindowState;
            toolbar.Visible = previousToolbarVisible;
        }
    }

    private void UpdateToolbar()
    {
        bool ready = initialized && webView != null && webView.CoreWebView2 != null;
        if (backButton != null) backButton.Enabled = ready && webView.CoreWebView2.CanGoBack;
        if (forwardButton != null) forwardButton.Enabled = ready && webView.CoreWebView2.CanGoForward;
        if (reloadButton != null) reloadButton.Enabled = ready;
        if (homeButton != null) homeButton.Enabled = ready;
    }

    private void GoBack()
    {
        if (initialized && webView.CoreWebView2 != null && webView.CoreWebView2.CanGoBack) webView.CoreWebView2.GoBack();
    }

    private void GoForward()
    {
        if (initialized && webView.CoreWebView2 != null && webView.CoreWebView2.CanGoForward) webView.CoreWebView2.GoForward();
    }

    private void ReloadPage()
    {
        if (initialized && webView.CoreWebView2 != null) webView.CoreWebView2.Reload();
    }

    private void GoHome()
    {
        if (initialized && webView.CoreWebView2 != null) webView.CoreWebView2.Navigate(HomeUrl);
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == (Keys.Alt | Keys.Left)) { GoBack(); return true; }
        if (keyData == (Keys.Alt | Keys.Right)) { GoForward(); return true; }
        if (keyData == Keys.F5) { ReloadPage(); return true; }
        if (keyData == (Keys.Control | Keys.H)) { GoHome(); return true; }
        return base.ProcessCmdKey(ref msg, keyData);
    }
}
