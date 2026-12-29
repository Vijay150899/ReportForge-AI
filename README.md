# ReportForge AI

**AI-assisted reporting with durable background jobs and human approval.**

A local, AI-assisted personal portfolio project by Vijay Amishetti. Demonstrates an enterprise-style report export workflow built with ASP.NET Core, Angular, SQLite and Ollama. It uses only synthetic sales data; it is not employer or client code.

## What problem does it solve?

Generating a large report inside an HTTP request can cause timeouts and poor user experience. ReportForge accepts a request, immediately returns a job ID, processes the report in the background, and provides a downloadable CSV when complete. An AI assistant lets users describe report requirements in natural language instead of choosing every field manually.

## Features

| Capability | Implementation |
|---|---|
| Natural-language report drafts | Local Qwen 3 0.6B via Ollama native tool calling |
| Human-in-the-loop | Review month and region, then explicitly approve before creating a report |
| Reliable factual answers | Database-grounded status; labelled C# read-only fallback for recognised status prompts |
| Asynchronous processing | ASP.NET Core API returns 202; BackgroundService claims jobs from SQLite |
| Durable queue | Jobs, audit history and CSV results survive restart |
| Retry | Simulated transient failure retries after 2s and 4s; maximum 3 attempts |
| Idempotency | Same UUID and matching parameters reuse one job; conflicting reuse returns 409 |
| Observability | Live status, attempt count, audit history and structured logging |
| CSV export | Download filtered synthetic sales data after successful completion |

## Technology stack

- **Backend:** C#, ASP.NET Core / .NET 10 LTS, Minimal APIs, hosted BackgroundService, Entity Framework Core SQLite 10.0.16
- **Frontend:** Angular 22, TypeScript 6, standalone component, signals, responsive dashboard
- **AI:** Ollama local HTTP API, Qwen3 0.6B, native function/tool calling, validated arguments
- **Data:** SQLite, synthetic seeded sales records, durable job and event tables

## Architecture

```mermaid
flowchart TD
    U[User / Angular dashboard] -->|Natural-language prompt| A[ASP.NET Core assistant endpoint]
    A -->|Two allowlisted tool definitions| L[Local Ollama / Qwen3]
    L -->|Proposed function and arguments| V[C# tool validation]
    V -->|Draft report| H[Human review and approval]
    V -->|Read-only status tool| Q[(SQLite job queue and audit)]
    A -->|Recognised status intent if tool omitted| Q
    H -->|Confirmed request + UUID| API[Report API]
    U -->|Manual controls| API
    API -->|202 Accepted or existing job| U
    API --> Q
    W[BackgroundService worker] -->|Claim pending job| Q
    W --> S[(Synthetic sales data)]
    S --> W
    W -->|Atomic CSV + audit / retry| Q
    U -->|Poll status and download CSV| API
```

### Design decisions

- **AI proposes; application code validates.** The LLM receives tool schemas, not direct SQL or unrestricted execution. A draft is not a created report. The API validates controlled inputs before enqueueing.
- **Status is grounded.** The status action returns actual job values from SQLite, not a model paraphrase. If the small model omits the status tool for one of the recognised read-only prompts, a clearly labelled C# fallback retrieves the latest job.
- **Persist before processing.** A database-backed queue survives restarts. A single-process semaphore protects short transitions; report generation runs outside it. Completion and CSV are stored in one transaction.
- **Control retries.** Backoff and a bounded attempt count prevent infinite retries. The failure mode is a deliberate simulation, not a production fault classifier.
- **At-least-once execution, one durable result.** Interrupted jobs can be replayed. This is not an exactly-once distributed processing guarantee.

## Run locally

Prerequisites:
- [.NET 10 SDK](https://dotnet.microsoft.com/en-us/download/dotnet/10.0) and ASP.NET Core 10 runtime
- [Node.js 24 LTS](https://nodejs.org/en/download), version 24.15.0 or newer within major 24 ([Angular compatibility](https://angular.dev/reference/versions))
- [Ollama](https://ollama.com/download), installed and running locally for AI features

```powershell
ollama pull qwen3:0.6b
ollama list
```

**Terminal 1 (backend):**

```powershell
cd backend
dotnet restore
dotnet run --urls http://localhost:5087
```

**Terminal 2 (frontend):**

```powershell
cd frontend
npm.cmd ci
npm.cmd start
```

On macOS or Linux use `npm ci` and `npm start`. Open **http://localhost:4200**. Keep both terminals running. The dev proxy routes API calls to port 5087. No paid API key is required; Ollama is only needed for the AI assistant, not manual report creation.

## Demo walkthrough

1. Ask **Generate December 2026 South region sales report**. Ollama should select `draft_report`; review the displayed month and region.
2. Click **Confirm and queue report**. The existing report API creates a job. Observe Queued → Running → Completed and download the 30-row CSV.
3. Ask **What is the status of the latest report?**. The status card returns the actual database state via either the selected tool or the labelled C# fallback.
4. In manual controls select **Fail first attempt, retry successfully**. Verify attempt 2 completes.
5. Click **Replay last request ID** to see the same job ID returned without a duplicate.
6. Select **Fail all three attempts** to observe terminal failure after 3 attempts. Restart the backend to demonstrate persistence.

The small local model can make errors or decline to call a tool. Verify AI-drafted values before approving. Unsupported outputs are rejected; manual controls remain available.

## API reference

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Local health |
| GET | `/api/options` | Available report settings |
| POST | `/api/assistant/ask` | Validated draft, verified latest status, or clarification; never automatically enqueues |
| POST | `/api/jobs` | 202 new job, 200 matching replay, 409 conflicting request key |
| GET | `/api/jobs` | Latest 100 jobs |
| GET | `/api/jobs/{id}` | Job and execution history |
| POST | `/api/jobs/{id}/cancel` | Cancel queued/retrying job |
| GET | `/api/jobs/{id}/download` | CSV when completed |

Example:

```powershell
$body = @{prompt='Generate December 2026 South region sales report'} | ConvertTo-Json
Invoke-RestMethod http://localhost:5087/api/assistant/ask -Method Post -ContentType application/json -Body $body
```

## Validation and testing

See [TEST-RESULTS.md](TEST-RESULTS.md) for the actual development and Windows verification, including limitations. From the repository root, with a local API running:

```powershell
node tests/api-smoke.mjs
```

Build the backend before launching the isolated tests (port 5089 and temporary SQLite databases). Run these separately, not concurrently:

```powershell
dotnet build backend/ReportForge.Api.csproj
node tests/restart-smoke.mjs
node tests/assistant-smoke.mjs
```

The assistant integration test uses a mock Ollama HTTP server to exercise valid/invalid tool calls, explicit confirmation, database grounding, fallback, and model-service unavailability. It does not measure actual model accuracy. The Windows walkthrough separately verified the real local model.

## Repository structure

```text
backend/
  Program.cs              API, data model, durable queue and worker
  ReportAssistant.cs      local AI integration, tool validation and fallback
  ReportForge.Api.csproj
frontend/
  src/main.ts             Angular dashboard and approval UI
  src/styles.css          responsive styles
  package.json            dependencies
  package-lock.json       reproducible dependency tree
tests/
  api-smoke.mjs           HTTP and job lifecycle verification
  restart-smoke.mjs       interrupted-work recovery
  assistant-smoke.mjs     mock-model integration
TEST-RESULTS.md
```

## Production considerations

This is a local single-process learning project, not a production-ready distributed platform or an autonomous multi-step agent. For production, add authentication, tenant-level authorization, limits/quotas, durable broker or distributed claims/leases, object storage for large files, secure downloads, observability, model evaluations, prompt-injection testing, and a proper server-side approval workflow. The demo's UI confirmation is not a security boundary. Keep the development servers bound to localhost. No sensitive data, database contents, compiled artifacts or credentials are included.

## Author

**Vijay Amishetti** · .NET Full Stack Developer  
[GitHub profile](https://github.com/Vijay150899)

AI-assisted personal portfolio demonstration, tested locally.
