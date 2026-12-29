using System.Net.Http.Json;
using System.Text.Json;

record AssistantRequest(string? Prompt);

/// <summary>Ollama selects one allowlisted tool. C# owns all business data and actions.</summary>
class ReportAssistant(HttpClient http, IConfiguration config, ILogger<ReportAssistant> log)
{
    private static readonly string[] Months = ["2026-10", "2026-11", "2026-12"];
    private static readonly string[] Regions = ["All", "North", "South", "East", "West"];

    public async Task<IResult> AskAsync(AssistantRequest input, ReportQueue queue, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(input.Prompt) || input.Prompt.Length > 500)
            return Results.BadRequest(new { error = "Enter a report request of 1–500 characters." });

        // No arbitrary URLs or web tools: only the local model server.
        var port = config.GetValue("ReportAssistant:OllamaPort", 11434);
        if (port is < 1 or > 65535) return Results.Problem("Invalid local Ollama port.");
        var endpoint = $"http://127.0.0.1:{port}/api/chat";
        var body = new
        {
            model = "qwen3:0.6b",
            stream = false,
            think = false,
            options = new { temperature = 0, num_ctx = 2048, num_predict = 160 },
            messages = new[]
            {
                new { role = "system", content = """
                    You are a sales report tool selector. Choose exactly one tool.
                    For report generation, call draft_report with exact month YYYY-MM and region.
                    Available months October, November, December 2026 only.
                    Available regions All, North, South, East, West.
                    Do not guess missing month or region or unsupported values. Ask the user.
                    For a request explicitly asking for the latest report's status, call latest_report_status with scope="latest".
                    No SQL, external actions, fake status, or other tools.
                    A report draft is not a created job; the user must confirm.
                    """ },
                new { role = "user", content = input.Prompt }
            },
            tools = new object[]
            {
                new { type = "function", function = new {
                    name = "draft_report",
                    description = "Prepare a sales CSV draft for the specified month and region. Do not execute.",
                    parameters = new { type = "object", properties = new {
                        month = new { type = "string", @enum = Months, description = "Month, in YYYY-MM" },
                        region = new { type = "string", @enum = Regions, description = "Sales region" }
                    }, required = new[] { "month", "region" } }
                }},
                new { type = "function", function = new {
                    name = "latest_report_status",
                    description = "Read the status of the most recently created report across all regions.",
                    parameters = new { type = "object", properties = new { scope = new { type = "string", @enum = new[] { "latest" }, description = "The latest report" } }, required = new[] { "scope" } }
                }}
            }
        };

        try
        {
            using var response = await http.PostAsJsonAsync(endpoint, body, ct);
            if (!response.IsSuccessStatusCode)
                return Results.Json(new { error = "Ollama rejected the request. Check that qwen3:0.6b is installed." }, statusCode: 502);

            using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct));
            if (!doc.RootElement.TryGetProperty("message", out var message) || message.ValueKind != JsonValueKind.Object)
                return InvalidOutput();

            if (!message.TryGetProperty("tool_calls", out var calls) || calls.ValueKind == JsonValueKind.Null ||
                (calls.ValueKind == JsonValueKind.Array && calls.GetArrayLength() == 0))
                {
                if (IsExplicitLatestStatus(input.Prompt))
                    return await LatestAsync(queue, true, ct);
                return Results.Ok(new { kind = "clarify", text = "Ask for October, November or December 2026 and a region, or ask for the latest report status. No job created." });
            }

            if (calls.ValueKind != JsonValueKind.Array || calls.GetArrayLength() != 1 ||
                calls[0].ValueKind != JsonValueKind.Object ||
                !calls[0].TryGetProperty("function", out var fn) || fn.ValueKind != JsonValueKind.Object ||
                !fn.TryGetProperty("name", out var name) || name.ValueKind != JsonValueKind.String ||
                !fn.TryGetProperty("arguments", out var args) || args.ValueKind != JsonValueKind.Object)
                return InvalidOutput();

            if (IsExplicitLatestStatus(input.Prompt) && name.GetString() != "latest_report_status")
                return await LatestAsync(queue, true, ct);

            if (name.GetString() == "draft_report")
            {
                if (args.EnumerateObject().Count() != 2 ||
                    !args.TryGetProperty("month", out var m) || m.ValueKind != JsonValueKind.String ||
                    !args.TryGetProperty("region", out var r) || r.ValueKind != JsonValueKind.String ||
                    !Months.Contains(m.GetString()) || !Regions.Contains(r.GetString()))
                    return InvalidOutput();
                return Results.Ok(new { kind = "draft", tool = "draft_report", month = m.GetString(), region = r.GetString(),
                    text = "Review these values before queuing. No report has been created." });
            }

            if (name.GetString() == "latest_report_status" &&
                ((args.EnumerateObject().Count() == 1 && args.TryGetProperty("scope", out var scope) &&
                 scope.ValueKind == JsonValueKind.String && scope.GetString() == "latest") || !args.EnumerateObject().Any()))
                return await LatestAsync(queue, false, ct);
            return InvalidOutput();
        }
        catch (HttpRequestException ex)
        {
            log.LogWarning(ex, "Local Ollama unavailable");
            return Results.Json(new { error = "Cannot connect to local Ollama. Start Ollama and try again." }, statusCode: 503);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return Results.Json(new { error = "The local model took too long. Try a shorter prompt." }, statusCode: 504);
        }
        catch (JsonException)
        {
            return InvalidOutput();
        }
    }

    // Only exact, clearly understood read-only requests may bypass an omitted AI tool.
    private static bool IsExplicitLatestStatus(string prompt)
    {
        var normalized = string.Join(" ", prompt.Trim().TrimEnd('.', '?', '!').ToLowerInvariant().Split(' ', StringSplitOptions.RemoveEmptyEntries));
        return normalized is "what is the status of the latest report"
            or "show the latest report status" or "latest report status"
            or "what is the latest report status" or "show the status of the latest report"
            or "call the latest_report_status tool to show the most recent report status";
    }

    private static async Task<IResult> LatestAsync(ReportQueue queue, bool fallback, CancellationToken ct)
    {
        var latest = (await queue.ListAsync(ct)).FirstOrDefault();
        return Results.Ok(new { kind = "status", tool = fallback ? "C# fallback: latest_report_status" : "latest_report_status",
            job = latest, text = latest is null ? "No reports found." : fallback
                ? "The model did not select the status tool. C# returned verified status from SQLite."
                : "Verified report status from SQLite." });
    }

    private static IResult InvalidOutput() => Results.UnprocessableEntity(new
    {
        error = "The model returned an unsupported or invalid tool call. No job created. Rephrase or use the manual report controls."
    });
}
