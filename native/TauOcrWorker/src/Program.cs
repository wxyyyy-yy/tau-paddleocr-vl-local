using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace TauOcrWorker;

internal static class Program
{
    internal const string Version = "0.3.0-native-supervisor.5";
    private static readonly UTF8Encoding Utf8NoBom = new(false);

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 1 && args[0] == "version")
            {
                Console.WriteLine(Version);
                return 0;
            }
            if (args.Length != 0 && !(args.Length == 1 && args[0] == "serve"))
                throw new WorkerStartupException("unsupported_command");
            return Serve();
        }
        catch (WorkerStartupException error)
        {
            Console.Error.WriteLine("tau-ocr-vl-worker: " + error.Code);
            return 2;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("tau-ocr-vl-worker: startup_failed (" + error.GetType().Name + ")");
            return 2;
        }
    }

    private static string Required(string name)
    {
        var value = Environment.GetEnvironmentVariable(name);
        if (string.IsNullOrWhiteSpace(value)) throw new WorkerStartupException("missing_" + name.ToLowerInvariant());
        return value;
    }

    private static int Serve()
    {
        var root = Path.GetFullPath(Required("TAU_PADDLEOCR_RUNTIME_ROOT"));
        if (!Directory.Exists(root) || root.Contains('\r') || root.Contains('\n') || root.Contains('\0'))
            throw new WorkerStartupException("invalid_runtime_root");
        var portText = Required("TAU_PADDLEOCR_PORT");
        if (!int.TryParse(portText, out var port) || port < 1024 || port > 65535)
            throw new WorkerStartupException("invalid_port");
        var token = Required("TAU_OCR_AUTH_TOKEN");
        if (token.Length != 64 || !token.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
            throw new WorkerStartupException("invalid_auth_token");

        var python = Path.GetFullPath(Path.Combine(root, ".venv", "Scripts", "python.exe"));
        var server = Path.GetFullPath(Path.Combine(root, "local-service", "server.py"));
        foreach (var expected in new[] { python, server })
            if (!expected.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !File.Exists(expected))
                throw new WorkerStartupException("incomplete_runtime");

        var logDir = Path.Combine(root, "logs");
        Directory.CreateDirectory(logDir);
        using var workerLog = new RotatingLog(Path.Combine(logDir, "worker.jsonl"), 1024 * 1024, 3);
        using var engineLog = new RotatingLog(Path.Combine(logDir, "engine.log"), 2 * 1024 * 1024, 3);
        using var childErr = new RotatingLog(Path.Combine(logDir, "worker-errors.log"), 512 * 1024, 2);
        workerLog.Event("info", "worker.starting", new()
        {
            ["version"] = Version,
            ["port"] = port,
            ["processId"] = Environment.ProcessId,
            ["runtime"] = root
        });

        var integrity = RuntimeIntegrity.Verify(root, new Dictionary<string, string>
        {
            ["local-service/server.py"] = server
        });
        workerLog.Event("info", integrity is null ? "integrity.dev_unregistered" : "integrity.verified", integrity is null ? null : new() { ["manifest"] = integrity });

        var startInfo = new ProcessStartInfo
        {
            FileName = python,
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = false,
            StandardOutputEncoding = Utf8NoBom,
            StandardErrorEncoding = Utf8NoBom
        };
        startInfo.ArgumentList.Add("-B");
        startInfo.ArgumentList.Add(server);
        startInfo.ArgumentList.Add("--port");
        startInfo.ArgumentList.Add(port.ToString(System.Globalization.CultureInfo.InvariantCulture));
        startInfo.Environment["PYTHONUTF8"] = "1";
        startInfo.Environment["PYTHONIOENCODING"] = "utf-8";
        startInfo.Environment["PYTHONDONTWRITEBYTECODE"] = "1";
        startInfo.Environment["TAU_OCR_AUTH_TOKEN"] = token;
        startInfo.Environment["TAU_OCR_MANAGED_WORKER"] = "1";
        startInfo.Environment["TAU_OCR_WORKER_PID"] = Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture);

        using var child = new Process { StartInfo = startInfo, EnableRaisingEvents = true };
        var redact = new TokenRedactor(token);
        child.OutputDataReceived += (_, received) =>
        {
            var line = received.Data;
            if (line is null) return;
            engineLog.Line(redact.Apply(line));
        };
        child.ErrorDataReceived += (_, received) =>
        {
            var line = received.Data;
            if (line is null) return;
            var clean = redact.Apply(line);
            engineLog.Line(clean);
            childErr.Line(clean);
        };
        void StopChild()
        {
            try
            {
                if (!child.HasExited)
                {
                    workerLog.Event("info", "worker.stopping_child", new() { ["childPid"] = child.Id });
                    child.Kill(entireProcessTree: true);
                    child.WaitForExit(8000);
                }
            }
            catch (Exception error)
            {
                workerLog.Event("warn", "worker.stop_failed", new() { ["error"] = error.GetType().Name });
            }
        }
        Console.CancelKeyPress += (_, eventArgs) => { eventArgs.Cancel = true; StopChild(); };
        AppDomain.CurrentDomain.ProcessExit += (_, _) => StopChild();

        try
        {
            if (!child.Start()) throw new WorkerStartupException("child_start_failed");
        }
        catch (Exception error)
        {
            workerLog.Event("error", "worker.spawn_failed", new() { ["error"] = error.GetType().Name });
            throw new WorkerStartupException("child_start_failed");
        }
        var childPid = child.Id;
        workerLog.Event("info", "engine.spawned", new() { ["childPid"] = childPid, ["port"] = port });
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();
        child.WaitForExit();
        // WaitForExit() without a timeout flushes asynchronous output events before we log termination.
        var exitCode = child.ExitCode;
        workerLog.Event(exitCode == 0 ? "info" : "error", "engine.exited", new() { ["childPid"] = childPid, ["exitCode"] = exitCode });
        return exitCode;
    }
}

internal sealed class WorkerStartupException(string code) : Exception(code)
{
    internal string Code { get; } = code;
}

internal sealed class TokenRedactor(string token)
{
    internal string Apply(string line) => line.Replace(token, "[REDACTED]", StringComparison.Ordinal);
}

internal static class RuntimeIntegrity
{
    private const string ManifestName = "runtime-integrity.json";
    private sealed record Entry(string Path, string Sha256, long Bytes);
    private sealed record Manifest(int Schema, string Version, List<Entry> Files);
    private static readonly string[] PayloadRoots = { ".venv", "models", "vendor", "local-service" };

    private static bool IsSchema3PayloadPath(string relative)
    {
        var parts = relative.Split('/');
        if (parts.Length < 2 || Array.IndexOf(PayloadRoots, parts[0]) < 0) return false;
        var invalid = Path.GetInvalidFileNameChars();
        foreach (var part in parts)
        {
            if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(' ') || part.EndsWith('.')) return false;
            if (part.IndexOfAny(invalid) >= 0) return false;
        }
        return true;
    }

    // Schema3 is closed over its payload roots: every regular file or reparse point not named by the authenticated manifest is rejected.
    // Python -B only suppresses cache writes; it can still read a planted .pyc, so __pycache__ is not exempt. Runtime logs live outside these roots.
    private static void CheckUnlisted(string directory, string prefix, HashSet<string> listed)
    {
        IEnumerable<string> entries;
        try { entries = Directory.EnumerateFileSystemEntries(directory); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { throw new WorkerStartupException("integrity_unreadable"); }
        foreach (var entry in entries)
        {
            FileAttributes attributes;
            try { attributes = File.GetAttributes(entry); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { throw new WorkerStartupException("integrity_unreadable"); }
            if ((attributes & FileAttributes.ReparsePoint) != 0) throw new WorkerStartupException("integrity_unexpected_entry");
            var name = Path.GetFileName(entry);
            var relative = prefix + "/" + name;
            if ((attributes & FileAttributes.Directory) != 0)
            {
                CheckUnlisted(entry, relative, listed);
            }
            else if (!listed.Contains(relative)) throw new WorkerStartupException("integrity_unlisted_file");
        }
    }

    internal static string? Verify(string root, Dictionary<string, string> resolved)
    {
        var manifestPath = Path.Combine(root, ManifestName);
        if (!File.Exists(manifestPath)) return null;
        Manifest manifest;
        try
        {
            manifest = JsonSerializer.Deserialize<Manifest>(File.ReadAllText(manifestPath, Encoding.UTF8), new JsonSerializerOptions { PropertyNameCaseInsensitive = true })
                ?? throw new WorkerStartupException("integrity_invalid");
        }
        catch (JsonException)
        {
            throw new WorkerStartupException("integrity_invalid");
        }
        if ((manifest.Schema != 2 && manifest.Schema != 3) || manifest.Files is null || manifest.Files.Count == 0)
            throw new WorkerStartupException("integrity_invalid");
        var required = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "local-service/server.py" };
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var work = new List<(Entry Item, string Full)>(manifest.Files.Count);
        // Phase 1: validate all manifest metadata, confinement, presence and exact sizes in manifest order.
        foreach (var item in manifest.Files)
        {
            if (item is null) throw new WorkerStartupException("integrity_invalid");
            if (manifest.Schema == 3 && (string.IsNullOrWhiteSpace(item.Path) || !IsSchema3PayloadPath(item.Path))) throw new WorkerStartupException("integrity_invalid");
            if (item is null || string.IsNullOrWhiteSpace(item.Path) || Path.IsPathRooted(item.Path) || item.Path.Contains("..") || item.Path.Contains('\\') || item.Sha256 is null || item.Sha256.Length != 64 || !item.Sha256.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) || item.Bytes < 0)
                throw new WorkerStartupException("integrity_invalid");
            if (!seen.Add(item.Path)) throw new WorkerStartupException("integrity_invalid");
            var full = Path.GetFullPath(Path.Combine(root, item.Path.Replace('/', Path.DirectorySeparatorChar)));
            if (!full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
                throw new WorkerStartupException("integrity_missing_file");
            resolved.TryGetValue(item.Path, out var expectedPath);
            if (expectedPath is not null && !string.Equals(Path.GetFullPath(expectedPath), full, StringComparison.OrdinalIgnoreCase))
                throw new WorkerStartupException("integrity_path_mismatch");
            var info = new FileInfo(full);
            if (info.Length != item.Bytes) throw new WorkerStartupException("integrity_size_mismatch");
            work.Add((item, full));
            required.Remove(item.Path);
        }
        if (required.Count != 0) throw new WorkerStartupException("integrity_incomplete");
        // Phase 2: hash every listed regular file with bounded parallelism. SHA-256 and complete coverage are unchanged;
        // higher concurrency only overlaps independent read-only streams so CPU/disk scheduling stalls do not serialize cold starts.
        Exception? hashFailure = null;
        var options = new ParallelOptions { MaxDegreeOfParallelism = Math.Min(4, Math.Max(1, Environment.ProcessorCount)) };
        Parallel.ForEach(work, options, (workItem, state) =>
        {
            if (state.IsStopped || Volatile.Read(ref hashFailure) is not null) { state.Stop(); return; }
            try
            {
                using var stream = new FileStream(workItem.Full, FileMode.Open, FileAccess.Read, FileShare.Read, 1024 * 1024, FileOptions.SequentialScan);
                var digest = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
                if (!string.Equals(digest, workItem.Item.Sha256, StringComparison.OrdinalIgnoreCase))
                    throw new WorkerStartupException("integrity_hash_mismatch");
            }
            catch (WorkerStartupException error)
            {
                if (Interlocked.CompareExchange(ref hashFailure, error, null) is null) state.Stop();
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                if (Interlocked.CompareExchange(ref hashFailure, new WorkerStartupException("integrity_unreadable"), null) is null) state.Stop();
            }
        });
        if (hashFailure is not null) throw hashFailure;
        if (manifest.Schema == 3)
        {
            foreach (var top in PayloadRoots) CheckUnlisted(Path.Combine(root, top), top, seen);
        }
        return manifest.Version;
    }
}

internal sealed class RotatingLog : IDisposable
{
    private readonly string _path;
    private readonly long _maxBytes;
    private readonly int _backups;
    private readonly object _gate = new();
    private bool _closed;

    internal RotatingLog(string path, long maxBytes, int backups)
    {
        _path = path;
        _maxBytes = maxBytes;
        _backups = backups;
    }

    private void Append(string content)
    {
        lock (_gate)
        {
            if (_closed) return;
            try
            {
                var bytes = new UTF8Encoding(false).GetBytes(content);
                var info = new FileInfo(_path);
                if (info.Exists && info.Length + bytes.Length > _maxBytes) Rotate();
                using var stream = new FileStream(_path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete, 16 * 1024, FileOptions.WriteThrough);
                stream.Write(bytes, 0, bytes.Length);
            }
            catch
            {
                // Logging must never take down the supervised engine or leak its output into the host budget.
            }
        }
    }

    private void Rotate()
    {
        for (var index = _backups - 1; index >= 1; index--)
        {
            var source = _path + "." + index;
            var destination = _path + "." + (index + 1);
            if (File.Exists(destination)) File.Delete(destination);
            if (File.Exists(source)) File.Move(source, destination);
        }
        if (File.Exists(_path)) File.Move(_path, _path + ".1", true);
    }

    internal void Line(string content) => Append(content.Replace("\r", "").Replace("\n", " ") + "\n");

    internal void Event(string level, string name, Dictionary<string, object?>? fields = null)
    {
        fields ??= new();
        fields["ts"] = DateTime.UtcNow.ToString("O");
        fields["level"] = level;
        fields["event"] = name;
        fields["workerPid"] = Environment.ProcessId;
        fields["workerVersion"] = Program.Version;
        Append(JsonSerializer.Serialize(fields) + "\n");
    }

    public void Dispose()
    {
        lock (_gate) _closed = true;
    }
}
