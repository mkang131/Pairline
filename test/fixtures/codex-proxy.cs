using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;

class CodexProxy {
    static int Main() {
        var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("PAIRLINE_TEST_NODE"),
            "\"" + Environment.GetEnvironmentVariable("PAIRLINE_TEST_SERVER") + "\"") {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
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
