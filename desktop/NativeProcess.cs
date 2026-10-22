using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace CodexStats.Desktop
{
    // Every application-owned process joins the job while suspended. A launcher crash
    // closes the non-inheritable job handle, killing npm, Node and their descendants.
    internal sealed class ProcessJob : IDisposable
    {
        private IntPtr handle;
        private readonly object gate = new object();
        public ProcessJob()
        {
            handle = Native.CreateJobObject(IntPtr.Zero, null);
            if (handle == IntPtr.Zero) throw Failure("CreateJobObject");
            Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            int length = Marshal.SizeOf(info);
            IntPtr pointer = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, pointer, false);
                if (!Native.SetInformationJobObject(handle, 9, pointer, (uint)length)) throw Failure("SetInformationJobObject");
            }
            catch { Native.CloseHandle(handle); handle = IntPtr.Zero; throw; }
            finally { Marshal.FreeHGlobal(pointer); }
        }
        private static Win32Exception Failure(string operation) { int code = Marshal.GetLastWin32Error(); return new Win32Exception(code, operation + ": " + new Win32Exception(code).Message); }
        public OwnedProcess Start(string executable, IList<string> arguments, string directory, IDictionary<string, string> environment, Action<string> output, Action<string> error)
        {
            lock (gate)
            {
                if (handle == IntPtr.Zero) throw new ObjectDisposedException("ProcessJob");
                return OwnedProcess.Create(handle, executable, arguments, directory, environment, output, error);
            }
        }
        public void Dispose()
        {
            lock (gate)
            {
                if (handle != IntPtr.Zero) { Native.CloseHandle(handle); handle = IntPtr.Zero; }
            }
        }
    }

    internal sealed class OwnedProcess : IDisposable
    {
        private AnonymousPipeServerStream input, output, error;
        private int processId;
        private StreamWriter writer;
        private Task<int> completion;
        public int Id { get { return processId; } }
        public Task<int> Completion { get { return completion; } }
        private OwnedProcess() { }
        public static OwnedProcess Create(IntPtr job, string executable, IList<string> arguments, string directory, IDictionary<string, string> environment, Action<string> onOutput, Action<string> onError)
        {
            OwnedProcess result = new OwnedProcess();
            Native.PROCESS_INFORMATION pi = new Native.PROCESS_INFORMATION();
            IntPtr attributes = IntPtr.Zero, handles = IntPtr.Zero, env = IntPtr.Zero;
            bool created = false;
            try
            {
                result.input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
                result.output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
                result.error = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
                IntPtr[] inherited = new IntPtr[] { result.input.ClientSafePipeHandle.DangerousGetHandle(), result.output.ClientSafePipeHandle.DangerousGetHandle(), result.error.ClientSafePipeHandle.DangerousGetHandle() };
                IntPtr size = IntPtr.Zero;
                Native.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
                attributes = Marshal.AllocHGlobal(size);
                if (!Native.InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) throw Failure("InitializeProcThreadAttributeList");
                handles = Marshal.AllocHGlobal(IntPtr.Size * inherited.Length);
                Marshal.Copy(inherited, 0, handles, inherited.Length);
                if (!Native.UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20002), handles, new IntPtr(IntPtr.Size * inherited.Length), IntPtr.Zero, IntPtr.Zero)) throw Failure("UpdateProcThreadAttribute");
                Native.STARTUPINFOEX startup = new Native.STARTUPINFOEX();
                startup.StartupInfo.cb = Marshal.SizeOf(startup);
                startup.StartupInfo.dwFlags = 0x100;
                startup.StartupInfo.hStdInput = inherited[0]; startup.StartupInfo.hStdOutput = inherited[1]; startup.StartupInfo.hStdError = inherited[2];
                startup.lpAttributeList = attributes;
                StringBuilder command = new StringBuilder(Quote(executable));
                foreach (string argument in arguments) command.Append(" ").Append(Quote(argument));
                SortedDictionary<string, string> variables = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables()) variables[(string)entry.Key] = (string)entry.Value;
                if (environment != null) foreach (KeyValuePair<string, string> entry in environment) variables[entry.Key] = entry.Value;
                StringBuilder block = new StringBuilder();
                foreach (KeyValuePair<string, string> entry in variables) block.Append(entry.Key).Append('=').Append(entry.Value).Append('\0');
                block.Append('\0');
                env = Marshal.StringToHGlobalUni(block.ToString());
                if (!Native.CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000000 | 0x00000004 | 0x00000400 | 0x00080000, env, directory, ref startup, out pi)) throw Failure("CreateProcess");
                created = true;
                if (!Native.AssignProcessToJobObject(job, pi.hProcess)) throw Failure("AssignProcessToJobObject");
                result.processId = (int)pi.dwProcessId;
                result.input.DisposeLocalCopyOfClientHandle(); result.output.DisposeLocalCopyOfClientHandle(); result.error.DisposeLocalCopyOfClientHandle();
                result.writer = new StreamWriter(result.input, new UTF8Encoding(false));
                result.writer.AutoFlush = true;
                if (Native.ResumeThread(pi.hThread) == UInt32.MaxValue) throw Failure("ResumeThread");
                Task outputTask = Pump(result.output, onOutput);
                Task errorTask = Pump(result.error, onError);
                IntPtr processHandle = pi.hProcess;
                result.completion = Task.Run(async delegate
                {
                    try
                    {
                        if (Native.WaitForSingleObject(processHandle, UInt32.MaxValue) != 0) throw Failure("WaitForSingleObject");
                        uint code;
                        if (!Native.GetExitCodeProcess(processHandle, out code)) throw Failure("GetExitCodeProcess");
                        await Task.WhenAll(outputTask, errorTask).ConfigureAwait(false);
                        return unchecked((int)code);
                    }
                    finally { Native.CloseHandle(processHandle); }
                });
                pi.hProcess = IntPtr.Zero; // completion now owns the original process handle
                return result;
            }
            catch
            {
                if (created) Native.TerminateProcess(pi.hProcess, 1);
                result.Dispose(); throw;
            }
            finally
            {
                if (pi.hThread != IntPtr.Zero) Native.CloseHandle(pi.hThread);
                if (pi.hProcess != IntPtr.Zero) Native.CloseHandle(pi.hProcess);
                if (attributes != IntPtr.Zero) { Native.DeleteProcThreadAttributeList(attributes); Marshal.FreeHGlobal(attributes); }
                if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
                if (env != IntPtr.Zero) Marshal.FreeHGlobal(env);
            }
        }
        private static Win32Exception Failure(string operation) { int code = Marshal.GetLastWin32Error(); return new Win32Exception(code, operation + ": " + new Win32Exception(code).Message); }
        private static async Task Pump(Stream stream, Action<string> callback)
        {
            try
            {
                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8, true, 4096, true))
                {
                    // Bound each line, including output from a broken install script.
                    char[] buffer = new char[2048]; StringBuilder line = new StringBuilder(); int count;
                    while ((count = await reader.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
                    {
                        for (int i = 0; i < count; i++)
                        {
                            char c = buffer[i];
                            if (c == '\n') { if (callback != null) callback(line.ToString().TrimEnd('\r')); line.Clear(); }
                            else { line.Append(c); if (line.Length >= 8192) { if (callback != null) callback(line.ToString()); line.Clear(); } }
                        }
                    }
                    if (line.Length > 0 && callback != null) callback(line.ToString());
                }
            }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
        }
        public void Send(string line) { try { writer.WriteLine(line); } catch (IOException) { } catch (ObjectDisposedException) { } }
        public void Dispose()
        {
            // The child may already have closed stdin. StreamWriter.Dispose flushes
            // even during cleanup and can throw a broken-pipe IOException; cleanup
            // must still close every remaining handle and allow the Form to exit.
            CloseQuietly(writer); writer = null;
            CloseQuietly(input); input = null;
            CloseQuietly(output); output = null;
            CloseQuietly(error); error = null;
        }
        private static void CloseQuietly(IDisposable value)
        { if (value != null) { try { value.Dispose(); } catch (IOException) { } catch (ObjectDisposedException) { } } }
        // CommandLineToArgvW-compatible quoting. No shell is involved.
        public static string Quote(string value)
        {
            StringBuilder result = new StringBuilder("\""); int slashes = 0;
            foreach (char c in value)
            {
                if (c == '\\') slashes++;
                else if (c == '"') { result.Append('\\', slashes * 2 + 1).Append(c); slashes = 0; }
                else { result.Append('\\', slashes).Append(c); slashes = 0; }
            }
            return result.Append('\\', slashes * 2).Append('"').ToString();
        }
    }

    internal static class Native
    {
        [StructLayout(LayoutKind.Sequential)] internal struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
        [StructLayout(LayoutKind.Sequential)] internal struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
        [StructLayout(LayoutKind.Sequential)] internal struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        { public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] internal struct STARTUPINFO
        { public int cb; public string lpReserved, lpDesktop, lpTitle; public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
        [StructLayout(LayoutKind.Sequential)] internal struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
        [StructLayout(LayoutKind.Sequential)] internal struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public uint dwProcessId, dwThreadId; }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool SetInformationJobObject(IntPtr job, int type, IntPtr information, uint length);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
        [DllImport("kernel32.dll")] internal static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory, ref STARTUPINFOEX startup, out PROCESS_INFORMATION information);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool TerminateProcess(IntPtr process, uint code);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool GetExitCodeProcess(IntPtr process, out uint code);
        [DllImport("kernel32.dll")] internal static extern IntPtr GetCurrentProcess();
        [DllImport("user32.dll")] internal static extern bool SetForegroundWindow(IntPtr window);
    }
}
