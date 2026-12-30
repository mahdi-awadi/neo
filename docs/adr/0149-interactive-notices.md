# ADR 0149 · Decouple interactive work from notice delivery

Accepted locally on 2026-12-20.

The dispatch path starts acknowledgements without waiting for the transport (ADR 0145).
Interactive opens, resumes, follow-ups and project messages could still wait indefinitely
on the same transport. A failed notice after delivery could even make the sender believe
the delivery itself failed.

Begin notices in order and contain asynchronous failures through the existing fault reporter.
An opening acknowledgement is informational. A delivery failure leaves the admitted worker
and its reservation intact. Inputs, limits, reload checks, handoffs, approval decisions and
capacity checks keep their existing authority. Real refusals and errors remain visible.

The runner can report a turn synchronously on startup, so the input must already be present.
If the SDK throws before returning a run, withdraw only that input, restore earlier attribution,
record the failed attempt and refresh the affected thread. The startup owner releases its
reservation. A replacement session or later input is unaffected.

An SDK can also reject after returning its handle. A failed completion write can leave
the same dead handle attached. Release the failed run's reservation, clear its input
state and warn the operator. Check the registry entry and the exact handle before
processing a late turn or detaching anything. Once a handoff owns the reservation,
only its completion releases it. A failure notice cannot keep the slot occupied.

Release a held opening before queuing the operator's next attempt. Announce an
opening or resume only after its final admission checks. A failed check after an
order was recorded leaves a terminal error. A dispatch control that is still
closing refuses input, even when there is no interactive completion to wait for.

An interactive company message claims its pending inbox rows together. Keep the
exact row IDs and any messages joined during handoff until the SDK takes its
first input. On a failed start, return those reports and notify the sender of
each joined message. A failure after the SDK reads the input must not replay
accepted work. An automatic wake of an idle dispatcher returns its own reports
on the same first-input boundary. A refused wake returns them immediately.

The same rule applies to queue acknowledgements and run notices. Issue the notice
through the original launcher with the todo's thread reference. A slow or failed
notification cannot change a saved submission, stall release in another project,
or stop a side lane from using its slot. Delivery may complete out of order. An
error reaches the fault reporter. This does not retry transport delivery.

At dispatch completion, record the result and queue the report before starting
delivery. A chat acknowledgement or a dispatcher wake cannot hold the next
brief. The same applies to a failed launch. A private workspace stays held for
the actual verification, commit observation and evidence generation. Once the
evidence file exists outside the workspace, its upload has no claim on the slot.
