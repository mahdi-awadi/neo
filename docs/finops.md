# Private portfolio dashboard and capacity review

Open Planner → Portfolio in the authenticated Workspace. Project rows bind to current, unambiguous
development checkouts. Company figures appear in their own row. The same Planner endpoint serves
English and Arabic. See [private records and follow-ups](adr/0183-private-planner-records-and-followups.md)
for UTC notices, currency configuration and operator confirmation.

## Figures and provenance

- Financial rows use only confirmed Planner records. The Financial records view shows the source
  reference, source line, effective and observed dates, period, fees, and confirmation. A correction
  takes effect after a second confirmation. Completing a reminder closes the obligation.
- Amounts stay in exact minor units with their recorded currency and exponent. Each total covers
  one category and one identical reporting period or effective day. A period intersecting the
  reporting window shows the whole recorded amount for that period. Observed zero is shown as zero.
- Delivery counts use the portfolio's exact verified task evidence. Backlog age uses the creation
  time of the oldest queued, waiting or retrying todo in the project. Hands-on time sums completed,
  operator-recorded intervals inside the reporting window. Missing intervals show as unavailable.
- The active incident count covers current development monitor evidence when the incident policy and
  its pins are available. An empty incident set with coverage shows zero. CPU figures are sample
  means and peaks. Health and behavior show passing checks divided by sampled checks, with the
  first and last sample, distinct count, and longest interior gap. This sampling measures observations
  at individual times.

## Optional monitor configuration

The normal Planner uses ledger and private Planner facts. To include monitoring, the daemon
accepts `NEO_FINOPS_MONITOR_MANIFEST` pointing to an existing absolute, private
[service monitor](adr/0178-scoped-service-monitor.md) manifest for the same ledger. The web
reader consults only local, settled monitor evidence, with the existing live pin, checkout and grant
requirements. Its reads work without resolving any credential or contacting a provider. Monitor
execution, scheduling, and access are configured through the existing monitor; setting this
variable adds no schedule.

Optional `finops` settings in that manifest control sample retention and capacity review. All
values are operator-configured:

| Setting | Meaning |
| --- | --- |
| `windowMs` | Rolling history window, between one hour and 90 days. |
| `minimumSpanMs` | Minimum time from first to last sample, at least 30 minutes and within the window. |
| `maximumGapMs` | Maximum interior gap and tolerated recency lag for a review, one minute to one day and shorter than the window. |
| `minimumSamples` | Required distinct sample count, from 3 to 256. |
| `lowPeakPercent` | Lower review threshold for a resource's observed peak, from 1 to 49. |
| `headroomPercent` | Reserved percentage of capacity, from 1 to 90. |
| `compatibleCpu` | Optional map of CPU pin aliases to operator-reviewed compatibility groups. Grouping asserts comparable CPU capacity and workload placement compatibility in the same account. |

Successful monitor settlement atomically retains up to 256 distinct observations per pin. The
private projection requires current dev checkout identity and Git revision, source, grant, pin and
latest settled observation. A missing, stale, revoked, imported, leased or failed current read
makes the history unavailable for that signal. A replacement pin starts its own history.

## Review a candidate

The dashboard presents resize candidates when repeated CPU, observed peaks and overlapping
healthy checks qualify. Displayed peaks and repeated high-CPU observations come from the
shared window. Higher peaks elsewhere in the retained history can rule out a downsize or
consolidation. Consolidation review additionally requires same-account resources in the
same compatibility group, comparable overlapping samples, and the sum of their peaks to fit
inside the configured headroom. It includes the observation window, peaks, risks, proof references
in the monitored resource panel, and the current evidence deadline. The operator reviews
workload peaks, memory, storage, placement and recovery before a separate change approval.

Use the full **Resource ID** from the monitored resource panel on both the cost and alternative
quote records. The ID binds the provider, account, endpoint and resource. When one confirmed quote
and cost match the exact scope, resource, currency, exponent and period, and the quote has confirmed
fees and a recent observation, the dashboard can show the difference for that period after fees.
The period must be current, and both rates must be effective by its start.
A signed difference describes the quote comparison. Consolidation has no single-resource rate
comparison. Missing rates or fees leave the comparison unavailable.

Local fixtures cover the read-only review and availability rules. Actual company figures, provider
coverage, operating time, and realized savings require separate authorized evidence.
