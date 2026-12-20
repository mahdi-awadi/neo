# ADR 0160 · Close parked workers quietly on reload

Accepted locally on 2026-12-20.

A registry entry stays running while its SDK stream waits for the next brief.
The old drain sent a wrap-up to every open stream. An idle reload could thus
start new model turns and reach the interruption deadline with no operator
work left. A live shutdown recorded three interrupts after all three sessions
had reported idle.

Use the same check for a waiting reload and the drain itself. Wait for in-flight
turns, queued input, active tools, background calls and outstanding SDK tasks.
A missing control or a failed observation gives no permission to assume idle.
Keep the existing maximum wait and the explicit immediate reload path.

Once draining, close a parked input once, without a new prompt. Ask a busy
session to wrap up once, then close its input as soon as the work settles.
Wait for its completion handler to record the final turn and release the
session. Keep the interruption deadline for a straggler. An error on one
control must leave the others able to save their resume targets. The rules
for side lanes, thread routing and provider-specific resume IDs stay in force.
