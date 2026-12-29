using Microsoft.EntityFrameworkCore;
using System.Globalization;
using System.Text;

var builder = WebApplication.CreateBuilder(args);
var dbPath = builder.Configuration["ReportForge:DatabasePath"] ?? Path.Combine(builder.Environment.ContentRootPath, "data", "reportforge.db");
Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(dbPath))!);
builder.Services.AddDbContextFactory<ReportDb>(o => o.UseSqlite(new Microsoft.Data.Sqlite.SqliteConnectionStringBuilder { DataSource = dbPath }.ToString()));
builder.Services.AddSingleton<ReportQueue>();
builder.Logging.AddFilter("Microsoft.EntityFrameworkCore.Database.Command", LogLevel.Warning);
builder.Services.AddHttpClient<ReportAssistant>(client => client.Timeout = TimeSpan.FromSeconds(60))
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false });
builder.Services.AddHostedService<ReportWorker>();
var app = builder.Build();
await app.Services.GetRequiredService<ReportQueue>().InitializeAsync();
app.MapGet("/api/health", () => Results.Ok(new { status = "ok", mode = "local-demo" }));
app.MapGet("/api/options", () => Results.Ok(new { months = new[] { "2026-10", "2026-11", "2026-12" }, regions = new[] { "All", "North", "South", "West", "East" }, faultModes = new[] { "None", "Transient", "Permanent" } }));
app.MapGet("/api/jobs", async (ReportQueue q, CancellationToken ct) => Results.Ok(await q.ListAsync(ct)));
app.MapGet("/api/jobs/{id:guid}", async (Guid id, ReportQueue q, CancellationToken ct) =>
    await q.DetailAsync(id, ct) is { } detail ? Results.Ok(detail) : Results.NotFound(new { error = "Job not found." }));
app.MapPost("/api/jobs", async (CreateReport request, ReportQueue q, CancellationToken ct) =>
{
    if (!Guid.TryParse(request.RequestKey, out _) ||
        !new[] { "2026-10", "2026-11", "2026-12" }.Contains(request.Month) ||
        !new[] { "All", "North", "South", "West", "East" }.Contains(request.Region) ||
        !new[] { "None", "Transient", "Permanent" }.Contains(request.FaultMode))
        return Results.BadRequest(new { error = "Valid UUID requestKey, month, region and faultMode are required." });
    var (job, outcome) = await q.EnqueueAsync(request, ct);
    return outcome switch {
        "conflict" => Results.Conflict(new { error = "Request key already belongs to different inputs." }),
        "created" => Results.Accepted($"/api/jobs/{job.Id}", job),
        _ => Results.Ok(job)
    };
});
app.MapPost("/api/jobs/{id:guid}/cancel", async (Guid id, ReportQueue q, CancellationToken ct) =>
    await q.CancelAsync(id, ct) switch {
        "missing" => Results.NotFound(new { error = "Job not found." }),
        "blocked" => Results.Conflict(new { error = "Only queued or retrying jobs can be cancelled." }),
        _ => Results.Ok(new { status = "Cancelled" })
    });
app.MapGet("/api/jobs/{id:guid}/download", async (Guid id, ReportQueue q, CancellationToken ct) =>
{
    var result = await q.DownloadAsync(id, ct);
    if (!result.Exists) return Results.NotFound(new { error = "Job not found." });
    if (result.Csv is null) return Results.Conflict(new { error = "Report is not ready." });
    return Results.File(Encoding.UTF8.GetBytes(result.Csv), "text/csv; charset=utf-8", $"sales-{result.Month}-{result.Region.ToLowerInvariant()}-{id.ToString()[..8]}.csv");
});
app.MapPost("/api/assistant/ask", async (AssistantRequest input, ReportAssistant ai, ReportQueue q, CancellationToken ct) =>
    await ai.AskAsync(input, q, ct));
app.Run();

record CreateReport(string? RequestKey, string? Month, string? Region, string? FaultMode);
record WorkItem(Guid Id, string Month, string Region, string FaultMode, int Attempts);
record JobView(Guid Id, string Month, string Region, string FaultMode, string Status, int Attempts, DateTime CreatedUtc, DateTime UpdatedUtc, DateTime? NextAttemptUtc, int? RowCount, string? Error);
record JobDetail(JobView Job, IReadOnlyList<EventView> Events);
record EventView(DateTime CreatedUtc, string State, string Message);
class ReportJob
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public string RequestKey { get; set; } = "";
    public string Month { get; set; } = "";
    public string Region { get; set; } = "";
    public string FaultMode { get; set; } = "None";
    public string Status { get; set; } = "Queued";
    public int Attempts { get; set; }
    public DateTime CreatedUtc { get; set; }
    public DateTime UpdatedUtc { get; set; }
    public DateTime? NextAttemptUtc { get; set; }
    public int? RowCount { get; set; }
    public string? Error { get; set; }
    public string? Csv { get; set; }
}
class JobEvent
{
    public int Id { get; set; }
    public Guid JobId { get; set; }
    public DateTime CreatedUtc { get; set; }
    public string State { get; set; } = "";
    public string Message { get; set; } = "";
}
class Sale
{
    public int Id { get; set; }
    public string Month { get; set; } = "";
    public string Region { get; set; } = "";
    public string Product { get; set; } = "";
    public int Quantity { get; set; }
    public int UnitPrice { get; set; }
}
class ReportDb(DbContextOptions<ReportDb> options) : DbContext(options)
{
    public DbSet<ReportJob> Jobs => Set<ReportJob>();
    public DbSet<JobEvent> Events => Set<JobEvent>();
    public DbSet<Sale> Sales => Set<Sale>();
    protected override void OnModelCreating(ModelBuilder b)
    {
        b.Entity<ReportJob>().HasIndex(x => x.RequestKey).IsUnique();
        b.Entity<ReportJob>().HasIndex(x => new { x.Status, x.NextAttemptUtc });
        b.Entity<JobEvent>().HasIndex(x => x.JobId);
        b.Entity<JobEvent>().HasOne<ReportJob>().WithMany().HasForeignKey(x => x.JobId);
        b.Entity<Sale>().HasIndex(x => new { x.Month, x.Region });
    }
}
class ReportQueue(IDbContextFactory<ReportDb> factory)
{
    // One API process / one worker: serialize short state transitions, never the actual report generation.
    private readonly SemaphoreSlim gate = new(1);
    private async Task<T> InDb<T>(Func<ReportDb, Task<T>> action, CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try { await using var db = await factory.CreateDbContextAsync(ct); return await action(db); }
        finally { gate.Release(); }
    }
    static JobView View(ReportJob j) => new(j.Id, j.Month, j.Region, j.FaultMode, j.Status, j.Attempts, j.CreatedUtc, j.UpdatedUtc, j.NextAttemptUtc, j.RowCount, j.Error);
    static void Event(ReportDb db, ReportJob j, string message)
    {
        j.UpdatedUtc = DateTime.UtcNow;
        db.Events.Add(new JobEvent { JobId = j.Id, CreatedUtc = j.UpdatedUtc, State = j.Status, Message = message });
    }
    public Task InitializeAsync() => InDb(async db =>
    {
        await db.Database.EnsureCreatedAsync();
        if (!await db.Sales.AnyAsync())
        {
            var regions = new[] { "North", "South", "East", "West" };
            var products = new[] { "Desk lamp", "USB hub", "Keyboard", "Laptop stand", "Notebook" };
            foreach (var month in new[] { "2026-10", "2026-11", "2026-12" })
                for (int i = 0; i < 120; i++)
                    db.Sales.Add(new Sale { Month = month, Region = regions[i % 4], Product = products[i % 5], Quantity = i % 7 + 1, UnitPrice = 100 + (i % 5) * 125 });
        }
        foreach (var job in await db.Jobs.Where(j => j.Status == "Running").ToListAsync())
        {
            job.Status = "Queued"; job.NextAttemptUtc = DateTime.UtcNow; job.Attempts = Math.Max(0, job.Attempts - 1);
            job.Error = "Interrupted by server restart; queued for replay.";
            Event(db, job, "Recovered interrupted report. No CSV was committed.");
        }
        await db.SaveChangesAsync();
        return true;
    }, CancellationToken.None);
    public Task<IReadOnlyList<JobView>> ListAsync(CancellationToken ct) => InDb<IReadOnlyList<JobView>>(async db =>
        (await db.Jobs.AsNoTracking().OrderByDescending(x => x.CreatedUtc).Take(100).ToListAsync(ct)).Select(View).ToList(), ct);
    public Task<JobDetail?> DetailAsync(Guid id, CancellationToken ct) => InDb<JobDetail?>(async db =>
    {
        var job = await db.Jobs.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id, ct);
        if (job is null) return null;
        var events = await db.Events.AsNoTracking().Where(x => x.JobId == id).OrderBy(x => x.Id).Select(x => new EventView(x.CreatedUtc, x.State, x.Message)).ToListAsync(ct);
        return new JobDetail(View(job), events);
    }, ct);
    public Task<(JobView Job, string Outcome)> EnqueueAsync(CreateReport request, CancellationToken ct) =>
        InDb(async db =>
        {
            var key = Guid.Parse(request.RequestKey!).ToString("D");
            var existing = await db.Jobs.SingleOrDefaultAsync(x => x.RequestKey == key, ct);
            if (existing is not null)
            {
                var same = existing.Month == request.Month && existing.Region == request.Region && existing.FaultMode == request.FaultMode;
                return (View(existing), same ? "existing" : "conflict");
            }
            var job = new ReportJob { RequestKey = key, Month = request.Month!, Region = request.Region!, FaultMode = request.FaultMode!, CreatedUtc = DateTime.UtcNow, NextAttemptUtc = DateTime.UtcNow };
            db.Jobs.Add(job); Event(db, job, "Accepted request and durably queued report.");
            await db.SaveChangesAsync(ct);
            return (View(job), "created");
        }, ct);
    public Task<string> CancelAsync(Guid id, CancellationToken ct) => InDb(async db =>
    {
        var j = await db.Jobs.SingleOrDefaultAsync(x => x.Id == id, ct);
        if (j is null) return "missing";
        if (j.Status == "Cancelled") return "ok";
        if (j.Status is not ("Queued" or "RetryScheduled")) return "blocked";
        j.Status = "Cancelled"; j.NextAttemptUtc = null; Event(db, j, "Cancelled by demo operator.");
        await db.SaveChangesAsync(ct); return "ok";
    }, ct);
    public Task<WorkItem?> ClaimAsync(CancellationToken ct) => InDb<WorkItem?>(async db =>
    {
        var now = DateTime.UtcNow;
        var j = await db.Jobs.Where(x => (x.Status == "Queued" || x.Status == "RetryScheduled") && x.NextAttemptUtc <= now)
            .OrderBy(x => x.NextAttemptUtc).ThenBy(x => x.CreatedUtc).FirstOrDefaultAsync(ct);
        if (j is null) return null;
        j.Status = "Running"; j.Attempts++; j.NextAttemptUtc = null;
        Event(db, j, $"Worker claimed attempt {j.Attempts}/3.");
        await db.SaveChangesAsync(ct); return new WorkItem(j.Id,j.Month,j.Region,j.FaultMode,j.Attempts);
    }, ct);
    public async Task<(string Csv, int Count)> GenerateAsync(WorkItem w, CancellationToken ct)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var query = db.Sales.AsNoTracking().Where(s => s.Month == w.Month);
        if (w.Region != "All") query = query.Where(s => s.Region == w.Region);
        var rows = await query.OrderBy(s => s.Id).ToListAsync(ct);
        var csv = new StringBuilder("OrderId,Month,Region,Product,Quantity,UnitPriceINR,TotalINR\r\n");
        foreach (var row in rows)
            csv.AppendFormat(CultureInfo.InvariantCulture, "{0},{1},{2},{3},{4},{5},{6}\r\n", row.Id,row.Month,row.Region,row.Product,row.Quantity,row.UnitPrice,row.Quantity * row.UnitPrice);
        return (csv.ToString(), rows.Count);
    }
    public Task CompleteAsync(WorkItem w, string csv, int count, CancellationToken ct) => InDb(async db =>
    {
        var j = await db.Jobs.SingleAsync(x => x.Id == w.Id,ct);
        if (j.Status != "Running" || j.Attempts != w.Attempts) return false;
        j.Csv=csv; j.RowCount=count; j.Status="Completed"; j.Error=null; Event(db,j,$"Committed CSV and {count} rows in SQLite.");
        await db.SaveChangesAsync(ct); return true;
    },ct);
    public Task FailAsync(WorkItem w, string reason, CancellationToken ct) => InDb(async db =>
    {
        var j = await db.Jobs.SingleAsync(x => x.Id == w.Id,ct);
        if(j.Status != "Running" || j.Attempts != w.Attempts) return false;
        j.Error=reason;
        if (j.Attempts < 3)
        {
            j.Status = "RetryScheduled"; j.NextAttemptUtc = DateTime.UtcNow.AddSeconds(Math.Pow(2,j.Attempts));
            Event(db,j,$"Attempt failed. Retry in {Math.Pow(2,j.Attempts):0} seconds.");
        }
        else { j.Status="Failed"; j.NextAttemptUtc=null; Event(db,j,"Retry limit reached. No CSV was committed."); }
        await db.SaveChangesAsync(ct); return true;
    },ct);
    public Task<(bool Exists,string? Csv,string Month,string Region)> DownloadAsync(Guid id,CancellationToken ct) =>
        InDb(async db => {
            var j=await db.Jobs.AsNoTracking().SingleOrDefaultAsync(x=>x.Id==id,ct);
            return j is null ? (false,(string?)null,"","") : (true,j.Status=="Completed"?j.Csv:null,j.Month,j.Region);
        },ct);
}
class ReportWorker(ReportQueue queue, ILogger<ReportWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var w = await queue.ClaimAsync(ct);
                if (w is null) { await Task.Delay(400,ct); continue; }
                try
                {
                    await Task.Delay(1400,ct); // Demo workload latency, not extra real work.
                    if (w.FaultMode=="Permanent" || (w.FaultMode=="Transient" && w.Attempts==1))
                        throw new InvalidOperationException("Simulated report processor failure.");
                    var (csv,count)=await queue.GenerateAsync(w,ct);
                    await queue.CompleteAsync(w,csv,count,ct);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
                catch (Exception ex)
                {
                    logger.LogWarning(ex,"Export attempt failed for {JobId}",w.Id);
                    await queue.FailAsync(w,"Report processing failed (demo or internal error).",ct);
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                logger.LogError(ex,"Queue loop error; retrying.");
                try { await Task.Delay(1000,ct); } catch (OperationCanceledException) { break; }
            }
        }
    }
}
