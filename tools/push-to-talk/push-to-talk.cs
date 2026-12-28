// CaelisLux' helper for push to talk, and for shortcuts with keys that you also type with, such as Shift + }. Windows tells a
// program when a shortcut is pressed, but not when it's let go, and it takes the keys away from all other programs. So this asks
// Windows a hundred times a second whether your own keys are down, and passes on only that. Other programs still get them.
//
// It never learns about any other key. Its arguments are the numbers of the keys in Windows: "86" is one that you hold, and
// "Shift+221" or "+77" one that you press, with exactly these of Ctrl, Alt and Shift. For the first one it writes "A" when it goes
// down and "a" when it goes up again, for the second one "B" and "b", and so on. For those that you press, it's only the big letter.
// CaelisLux starts it when you go into a voice channel and ends it when you leave, and it also ends by itself together with CaelisLux.
//
// build.ps1 makes the program with the compiler that is a part of Windows. That one knows C# 5.
using System;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

[assembly: AssemblyTitle("CaelisLux shortcuts")]
[assembly: AssemblyProduct("CaelisLux")]
[assembly: AssemblyDescription("Tells CaelisLux whether the keys that you chose are down")]
[assembly: AssemblyVersion("1.1.0.0")]

static class PushToTalk
{
    const int Pause = 10; // ms
    const int Most = 8; // keys
    const int Shift = 16, Ctrl = 17, Alt = 18, LeftWindows = 91, RightWindows = 92;

    sealed class Chosen
    {
        public int Key;
        public bool Press, WithCtrl, WithAlt, WithShift, Down;
    }

    [DllImport("user32.dll")]
    static extern short GetAsyncKeyState(int key);

    static bool IsDown(int key) { return GetAsyncKeyState(key) < 0; }

    static bool HasItsOthers(Chosen one)
    {
        return IsDown(Ctrl) == one.WithCtrl && IsDown(Alt) == one.WithAlt && IsDown(Shift) == one.WithShift && !IsDown(LeftWindows) && !IsDown(RightWindows);
    }

    static Chosen Read(string text)
    {
        string[] parts = text.Split('+');
        var one = new Chosen { Press = parts.Length > 1 };
        if (!int.TryParse(parts[parts.Length - 1], NumberStyles.None, CultureInfo.InvariantCulture, out one.Key) || one.Key < 1 || one.Key > 254) return null;
        for (int i = 0; i < parts.Length - 1; i++)
        {
            if (parts[i] == "Ctrl") one.WithCtrl = true;
            else if (parts[i] == "Alt") one.WithAlt = true;
            else if (parts[i] == "Shift") one.WithShift = true;
            else if (parts[i] != "" || parts.Length != 2) return null;
        }
        // You may still hold the keys that you've just chosen. That isn't a press.
        if (one.Press) one.Down = IsDown(one.Key);
        return one;
    }

    static int Main(string[] arguments)
    {
        if (arguments.Length < 1 || arguments.Length > Most) return 2;
        Chosen[] all = Array.ConvertAll(arguments, Read);
        if (Array.IndexOf(all, null) >= 0) return 2;
        Stream output = Console.OpenStandardOutput();
        var watch = new Thread(EndWithCaelisLux) { IsBackground = true };
        watch.Start();
        try
        {
            for (;;)
            {
                for (int i = 0; i < all.Length; i++)
                {
                    bool now = IsDown(all[i].Key);
                    if (now == all[i].Down) continue;
                    all[i].Down = now;
                    if (all[i].Press && (!now || !HasItsOthers(all[i]))) continue;
                    output.WriteByte((byte)((now ? 'A' : 'a') + i));
                    output.Flush();
                }
                Thread.Sleep(Pause);
            }
        }
        catch (IOException) { return 0; } // CaelisLux is gone
    }

    static void EndWithCaelisLux()
    {
        try
        {
            Stream input = Console.OpenStandardInput();
            while (input.ReadByte() >= 0) { }
        }
        catch (IOException) { }
        Environment.Exit(0);
    }
}
