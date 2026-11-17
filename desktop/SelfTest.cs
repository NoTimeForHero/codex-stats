using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;

namespace CodexStats.Desktop
{
    internal static class SelfTest
    {
        // This probe exercises real Win32 process creation, pipe inheritance, quoting,
        // Node/npm discovery and recursive Job Object cleanup without opening a window.
        public static int Run()
        {
            NodeEnvironment node;
            using (ProcessJob job = new ProcessJob()) node = NodeEnvironment.Detect(job).GetAwaiter().GetResult();
            string[] expected = new string[] { "space value", "quote\"inside", "trailing\\", "кириллица & $() ` literal", "" };
            string output = "", errors = "";
            using (ProcessJob job = new ProcessJob())
            {
                List<string> args = new List<string>(new string[] { "-e", "process.stdin.once('data',b=>process.stdout.write(JSON.stringify({args:process.argv.slice(1),stdin:b.toString().trim()})+'\\n',()=>process.exit(0)))" });
                args.AddRange(expected);
                using (OwnedProcess child = job.Start(node.Executable, args, Program.BaseDirectory, null, delegate(string line) { output = line; }, delegate(string line) { errors = line; }))
                {
                    child.Send("{\"type\":\"probe\"}");
                    if (!child.Completion.Wait(TimeSpan.FromSeconds(15))) throw new Exception("Process/pipe probe timed out. stdout=" + output + "; stderr=" + errors);
                    if (child.Completion.Result != 0) throw new Exception("Process/pipe probe failed, exit=" + child.Completion.Result + "; stderr=" + errors);
                }
            }
            Dictionary<string, object> result = Json.Read(output);
            System.Collections.IList actual = result["args"] as System.Collections.IList;
            if (actual == null || actual.Count != expected.Length) throw new Exception("Argument quoting probe failed.");
            for (int i = 0; i < expected.Length; i++) if ((string)actual[i] != expected[i]) throw new Exception("Argument quoting mismatch at " + i);
            if (Json.Text(result, "stdin") != "{\"type\":\"probe\"}") throw new Exception("stdin probe failed.");
            int childId = 0, grandchildId = 0;
            using (ManualResetEvent ready = new ManualResetEvent(false))
            {
                ProcessJob job = new ProcessJob();
                OwnedProcess child = null;
                try
                {
                    child = job.Start(node.Executable, new string[] { "-e", "const cp=require('node:child_process');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(JSON.stringify({child:process.pid,grandchild:c.pid}));setInterval(()=>{},1000);" }, Program.BaseDirectory, null,
                        delegate(string line) { Dictionary<string, object> data = Json.Read(line); childId = Convert.ToInt32(data["child"]); grandchildId = Convert.ToInt32(data["grandchild"]); ready.Set(); }, null);
                    if (!ready.WaitOne(TimeSpan.FromSeconds(15))) throw new Exception("Job descendant probe timed out.");
                    job.Dispose();
                    if (!child.Completion.Wait(TimeSpan.FromSeconds(10))) throw new Exception("Job did not terminate direct child.");
                    if (Alive(childId) || Alive(grandchildId)) throw new Exception("Job left descendants running.");
                }
                finally { job.Dispose(); if (child != null) child.Dispose(); }
            }
            UpdateSelfTest.Run();
            Console.WriteLine(Json.Write(new { ok = true, node = node.Version, abi = node.Abi, quoting = true, stdin = true, descendantCleanup = true, releaseUpdater = true }));
            return 0;
        }
        private static bool Alive(int id)
        {
            try { using (Process process = Process.GetProcessById(id)) return !process.HasExited; }
            catch (ArgumentException) { return false; }
        }
        // Integration harness: force-terminate this executable after its JSON file
        // appears, then verify both recorded Node PIDs disappeared without managed
        // cleanup running. The exact same ProcessJob implementation owns the UI server.
        public static int RunFixture(string output)
        {
            if (!Path.IsPathRooted(output)) throw new ArgumentException("Fixture output path must be absolute.");
            using (ProcessJob job = new ProcessJob())
            {
                NodeEnvironment node = NodeEnvironment.Detect(job).GetAwaiter().GetResult();
                using (OwnedProcess child = job.Start(node.Executable, new string[] { "-e", "const cp=require('node:child_process');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(JSON.stringify({child:process.pid,grandchild:c.pid}));setInterval(()=>{},1000);" }, Program.BaseDirectory, null,
                    delegate(string line) { Dictionary<string, object> ids = Json.Read(line); ids["launcher"] = Process.GetCurrentProcess().Id; File.WriteAllText(output, Json.Write(ids)); }, null))
                { child.Completion.GetAwaiter().GetResult(); }
            }
            return 0;
        }
    }
}
