// native/mouse-state/MouseState.cs · Agent-Main（0.4.3 A1）
//
// 极小 Windows 原生鼠标按键探针（.NET Framework 4.0 / C# 5 兼容，无第三方依赖）。
// 只读主鼠标按钮（按 SM_SWAPBUTTON 映射物理左键），不查询键盘、不读取文件/环境内容、
// 不移动鼠标、不注入输入、不请求管理员权限。
//
// 协议（stdin/stdout，UTF-8/ASCII 行）：
//   启动：READY:<0|1>            一次性启动预采样（读取失败则直接退出非 0）
//   请求：<1..12 位数字>\n
//   回应：<同一 id>:<0|1>        0=当前未按下，1=当前按下
//   输入 EOF：正常退出 0
//   非法请求行：stderr PROTOCOL_ERROR，退出 2（fail closed）
//   未捕获异常：stderr HELPER_ERROR，退出 1（fail closed）
//
// 父进程必须重定向 stdin/stdout；任何启动失败/超时/协议错误/进程退出都必须让上层
// 停止拖拽（不得退回无物理检查的旧路径）。

using System;
using System.Globalization;
using System.Runtime.InteropServices;

internal static class MouseStateHelper
{
    private const int SmSwapButton = 23;
    private const int VkLeftButton = 0x01;
    private const int VkRightButton = 0x02;
    private const int DownMask = 0x8000;

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    /// <summary>只查询主鼠标按钮；高位=当前按下，低位忽略。</summary>
    private static int PrimaryButtonDown()
    {
        bool swapped = GetSystemMetrics(SmSwapButton) != 0;
        int vKey = swapped ? VkRightButton : VkLeftButton;
        short state = GetAsyncKeyState(vKey);
        return (state & DownMask) != 0 ? 1 : 0;
    }

    private static bool IsRequestLine(string line)
    {
        if (string.IsNullOrEmpty(line) || line.Length > 12) return false;
        for (int index = 0; index < line.Length; index++)
        {
            char value = line[index];
            if (value < '0' || value > '9') return false;
        }
        return true;
    }

    private static int Run()
    {
        // 启动预采样：API 不可用/异常时直接 fail closed，避免“先开始拖动、随后才发现没有检查”。
        int initial = PrimaryButtonDown();
        Console.Out.WriteLine("READY:" + initial.ToString(CultureInfo.InvariantCulture));
        Console.Out.Flush();

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (!IsRequestLine(line))
            {
                Console.Error.WriteLine("PROTOCOL_ERROR");
                return 2;
            }
            int down = PrimaryButtonDown();
            Console.Out.WriteLine(line + ":" + down.ToString(CultureInfo.InvariantCulture));
            Console.Out.Flush();
        }
        return 0;
    }

    private static int Main(string[] args)
    {
        // 不接受任何参数：不读取路径、不建临时文件，避免被用作通用探针。
        if (args != null && args.Length != 0)
        {
            Console.Error.WriteLine("ARGS_REJECTED");
            return 2;
        }
        try
        {
            return Run();
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("HELPER_ERROR:" + error.GetType().Name);
            return 1;
        }
    }
}
