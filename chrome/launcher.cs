using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;

class Pairline {
    static int Main() {
        var root = AppDomain.CurrentDomain.BaseDirectory;
        var node = File.ReadAllText(Path.Combine(root, "node-path.txt")).Trim();
        var start = new ProcessStartInfo(node, "\""+Path.Combine(root, "host.cjs")+"\"") {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        using (var child = Process.Start(start)) {
            Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream)
                .ContinueWith(input => child.StandardInput.Close());
            var output = Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
            var error = Pump(child.StandardError.BaseStream, Console.OpenStandardError());
            child.WaitForExit();
            Task.WaitAll(output, error);
            return child.ExitCode;
        }
    }

    static async Task Pump(Stream input, Stream output) {
        var buffer = new byte[4096];
        int count;
        while ((count = await input.ReadAsync(buffer, 0, buffer.Length)) > 0) {
            await output.WriteAsync(buffer, 0, count);
            await output.FlushAsync();
        }
    }
}
