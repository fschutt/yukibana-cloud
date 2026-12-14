// One runner and its run (runtime/run-session.ts), over a transport the
// test speaks for: lazy start, needs refused before any download, failures
// by name, silence that is not slowness, cancel that keeps a warm runner,
// input, and output batched per task.
//
//   node --test light/modules/          (Node 22.18 or later: loads the TypeScript source)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunSession } from '../runtime/run-session.ts';
import { fakeClock, fakeTransport, hostBuilt, recorder, request, served, settle } from './run-fakes.mjs';

/** A session of `source` with the fake transport and clock. */
function sessionOf(source = hostBuilt(), transportOptions = {}) {
	const clock = fakeClock();
	const { transport, runners } = fakeTransport(transportOptions);
	const session = new RunSession(source, transport, { timers: clock.timers, now: clock.now });
	return { session, transport, runners, clock };
}

test('a session starts no runner and fetches nothing until it is first asked to run', async () => {
	const source = served();
	const { session, transport } = sessionOf(source);
	await settle();
	assert.equal(transport.starts, 0);
	assert.deepEqual(source.locator.calls, { file: 0, packInfo: 0, stillCurrent: 0 });
	assert.deepEqual(session.state, { kind: 'idle' });
});

test('a runner the page cannot host is refused by name before anything is downloaded', async () => {
	const needsIsolation = { runner: { default: { crossOriginIsolated: 'required', sameOriginPacks: false } } };
	const { session, transport } = sessionOf(hostBuilt('Hylo', needsIsolation), { crossOriginIsolated: false });
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	assert.equal(run.state.kind, 'unavailable');
	assert.match(run.state.problem.reason, /Hylo's runner, to run a program, needs a cross-origin isolated page/);
	assert.equal(transport.starts, 0);
	assert.equal(session.busy, false);
});

test('mutation testing is refused when the pack is on another origin, while its tests still run', async () => {
	const requires = { runner: { default: { crossOriginIsolated: 'no', sameOriginPacks: false }, requests: { mutate: { sameOriginPacks: true } } } };
	const { session, runners } = sessionOf(served({ id: 'javascript', name: 'JavaScript', requires }));
	const mutate = recorder();
	session.run(request('mutate'), mutate.listener);
	assert.equal(mutate.state.kind, 'unavailable');
	assert.deepEqual(mutate.state.problem.missing, ['sameOriginPacks']);
	const tests = recorder();
	session.run(request('test'), tests.listener);
	await settle();
	assert.equal(runners.length, 1);
	assert.equal(runners[0].runs[0].type, 'test');
});

test('a page that is not cross-origin isolated tells the reader that programs cannot read input', async () => {
	const { session } = sessionOf(hostBuilt(), { crossOriginIsolated: false });
	const run = recorder();
	session.run(request(), run.listener);
	const notices = run.events.filter((e) => e.type === 'notice');
	assert.equal(notices.length, 1);
	assert.match(notices[0].text, /Hylo's programs cannot read what is typed on this page/);
});

test('a runner still downloading on a slow connection is not failed while it reports progress', async () => {
	const { session, runners, clock } = sessionOf();
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	const [runner] = runners;
	for (let loaded = 1; loaded <= 5; loaded += 1) {
		clock.advance(25_000);
		runner.post({ type: 'loading', label: 'hylo.wasm', loaded: loaded * 1e6, total: 40e6 });
	}
	assert.deepEqual(run.state, { kind: 'loading', progress: { label: 'hylo.wasm', loaded: 5e6, total: 40e6 } });
	assert.deepEqual(session.state, { kind: 'starting', progress: { label: 'hylo.wasm', loaded: 5e6, total: 40e6 } });
	assert.equal(runner.terminated, false);
	runner.post({ type: 'phase', text: 'Compiling' });
	clock.advance(120_000);
	assert.deepEqual(run.state, { kind: 'running', phase: 'Compiling', waiting: false }, 'a program that is quiet once started is its own business');
});

test('a runner that says nothing while it starts is stopped and the run fails by name', async () => {
	const { session, runners, clock } = sessionOf();
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	runners[0].post({ type: 'loading', label: 'hylo.wasm', loaded: 1, total: 40e6 });
	clock.advance(30_000);
	assert.equal(run.state.kind, 'failed');
	assert.equal(run.state.failure.kind, 'stall');
	assert.match(run.state.failure.reason, /Hylo's runner said nothing for 30 s while it started/);
	assert.equal(runners[0].terminated, true);
	assert.equal(session.state.kind, 'failed');
	const again = recorder();
	session.run(request(), again.listener);
	await settle();
	assert.equal(runners.length, 2, 'the next run tries again with a new runner');
});

test('a runner that names its phase and then stalls in its download fails as a stall, by name', async () => {
	const { session, runners, clock } = sessionOf();
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	const [runner] = runners;
	runner.post({ type: 'phase', text: 'Loading the compiler' });
	clock.advance(60_000);
	assert.deepEqual(run.state, { kind: 'running', phase: 'Loading the compiler', waiting: false }, 'a phase with no download yet is not watched');
	runner.post({ type: 'loading', label: 'clang.wasm', loaded: 1, total: 100 });
	clock.advance(29_999);
	assert.equal(run.state.kind, 'loading');
	runner.post({ type: 'loading', label: 'clang.wasm', loaded: 2, total: 100 });
	clock.advance(29_999);
	assert.equal(run.state.kind, 'loading', 'progress restarts the timer');
	clock.advance(1);
	assert.equal(run.state.kind, 'failed');
	assert.equal(run.state.failure.kind, 'stall');
	assert.match(run.state.failure.reason, /Hylo's runner said nothing for 30 s/);
	assert.equal(runner.terminated, true);
	assert.equal(session.busy, false);
});

test('a runner that finishes its download and starts the program is no longer watched for silence', async () => {
	const { session, runners, clock } = sessionOf();
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	const [runner] = runners;
	runner.post({ type: 'phase', text: 'Loading' }, { type: 'loading', label: 'ghc.wasm', loaded: 100, total: 100 }, { type: 'phase', text: 'Running' });
	clock.advance(600_000);
	assert.deepEqual(run.state, { kind: 'running', phase: 'Running', waiting: false });
	assert.equal(runner.terminated, false);
});

test("a runner that cannot load names the URL that failed", async () => {
	const source = served({ currency: 'current' });
	const { session, runners } = sessionOf(source);
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	runners[0].fail('');
	await settle();
	assert.equal(run.state.kind, 'failed');
	assert.equal(run.state.failure.kind, 'load');
	assert.match(run.state.failure.reason, /^Could not load https:\/\/light\.example\/packs\/cpp\/runner\.js: /);
	assert.equal(source.locator.calls.stillCurrent, 1, 'it asked whether the build is still served');
});

test('a runner that cannot load because the packs were updated tells the reader to reload the page', async () => {
	const source = served({ currency: 'replaced' });
	const { session, runners } = sessionOf(source);
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	runners[0].fail('');
	await settle();
	assert.deepEqual(run.states.map((s) => s.kind), ['loading', 'failed', 'failed']);
	assert.equal(run.state.failure.kind, 'replaced');
	assert.match(run.state.failure.reason, /the packs were updated; reload the page/);
	assert.equal(session.state.failure.kind, 'replaced');
});

test('a runner whose pinned packs cannot be located fails the run with the locator\'s reason', async () => {
	const { session, transport } = sessionOf(served());
	transport.failNextStart = new Error("Could not load the packs' index (https://light.example/packs/index.json): offline");
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	assert.equal(run.state.failure.kind, 'locate');
	assert.match(run.state.failure.reason, /packs' index/);
});

test('output of one stream arrives in the order printed, a burst as one event', async () => {
	const { session, runners } = sessionOf();
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	const printed = Array.from({ length: 1000 }, (_, i) => ({ type: 'stdout', text: `line ${i}\n` }));
	runners[0].post(...printed);
	const outputs = run.events.filter((e) => e.type === 'output');
	assert.equal(outputs.length, 1);
	assert.deepEqual(outputs[0].pieces, printed.map((m) => m.text));
});

test('output of two streams keeps its interleaving, and other messages keep their place', async () => {
	const { session, runners } = sessionOf();
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	runners[0].post(
		{ type: 'stdout', text: 'Name? ' },
		{ type: 'mark', name: 'first-stdout', ms: 3 },
		{ type: 'stdout', text: 'Hello, Ada\n' },
		{ type: 'stdout', text: '' },
		{ type: 'stderr', text: 'warning: unused\n' },
		{ type: 'stdout', text: 'done\n' },
	);
	assert.deepEqual(
		run.events.filter((e) => e.type !== 'state'),
		[
			{ type: 'output', stream: 'stdout', pieces: ['Name? '] },
			{ type: 'mark', name: 'first-stdout', ms: 3 },
			{ type: 'output', stream: 'stdout', pieces: ['Hello, Ada\n'] },
			{ type: 'output', stream: 'stderr', pieces: ['warning: unused\n'] },
			{ type: 'output', stream: 'stdout', pieces: ['done\n'] },
		],
	);
});

test('a message the pack contract does not allow is named, never shown as output', async () => {
	const { session, runners } = sessionOf();
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	runners[0].post({ type: 'stdout', text: 42 }, { type: 'progress-bar', percent: 3 });
	assert.equal(run.text(), '');
	const problems = run.events.filter((e) => e.type === 'problem');
	assert.equal(problems.length, 1, 'a newer type is ignored without a word');
	assert.match(problems[0].text, /Hylo's runner sent a message the pack contract does not allow, and it was ignored: a 'stdout' message has no text/);
});

test('a line typed before the program asks reaches it when it asks, and Ctrl-D then lets it read on', async () => {
	const { session, runners } = sessionOf();
	const run = recorder();
	const handle = session.run(request(), run.listener);
	await settle();
	const [runner] = runners;
	handle.input('Ada');
	assert.deepEqual(runner.inputs, [], 'nothing is written before the runner asks');
	runner.post({ type: 'stdout', text: 'Name? ' }, { type: 'stdin' });
	assert.deepEqual(runner.inputs, ['Ada\n']);
	assert.equal(run.state.waiting, false);
	runner.post({ type: 'stdin' });
	assert.deepEqual(run.state, { kind: 'running', phase: 'Running', waiting: true });
	handle.input(null);
	handle.input('more');
	runner.post({ type: 'stdin' });
	assert.deepEqual(runner.inputs, ['Ada\n', null, 'more\n']);
});

test('stopping a run tells the runner to cancel, and a runner that answers keeps its worker for the next run', async () => {
	const { session, runners, clock } = sessionOf();
	const first = recorder();
	const handle = session.run(request('run', 'loop'), first.listener);
	await settle();
	const [runner] = runners;
	runner.post({ type: 'phase', text: 'Running' });
	handle.cancel();
	assert.equal(first.state.kind, 'stopped');
	assert.equal(runner.cancels, 1);
	assert.equal(session.busy, true, 'the runner is not free until it answers');
	runner.post({ type: 'stdout', text: 'late\n' }, { type: 'exit', code: 130, reusable: true });
	assert.equal(first.text(), '', "a stopped run's late output goes nowhere");
	clock.advance(5_000);
	assert.equal(runner.terminated, false);
	assert.equal(session.busy, false);
	const second = recorder();
	session.run(request(), second.listener);
	await settle();
	assert.equal(runners.length, 1, 'the warm runner took the next run');
	assert.equal(runner.runs.length, 2);
});

test('a runner that ignores cancel is terminated after the grace period, and the next run starts a fresh one', async () => {
	const { session, runners, clock } = sessionOf();
	const handle = session.run(request('run', 'loop'), recorder().listener);
	await settle();
	runners[0].post({ type: 'phase', text: 'Running' });
	handle.cancel();
	clock.advance(999);
	assert.equal(runners[0].terminated, false);
	clock.advance(1);
	assert.equal(runners[0].terminated, true);
	assert.equal(session.busy, false);
	session.run(request(), recorder().listener);
	await settle();
	assert.equal(runners.length, 2);
});

test('a runner that ends without saying it is reusable is terminated; one that says so is kept', async () => {
	const { session, runners } = sessionOf();
	const once = recorder();
	session.run(request(), once.listener);
	await settle();
	runners[0].post({ type: 'stdout', text: '1\n' }, { type: 'exit', code: 0 });
	assert.deepEqual(once.state, { kind: 'ended', code: 0, seconds: 0 });
	assert.equal(runners[0].terminated, true);
	assert.deepEqual(session.state, { kind: 'idle' });
	session.run(request(), recorder().listener);
	await settle();
	runners[1].post({ type: 'exit', code: 0, reusable: true });
	assert.equal(runners[1].terminated, false);
	assert.deepEqual(session.state, { kind: 'ready' });
});

test('a runner that fails after it loaded fails the run as a crash, and the next run starts afresh', async () => {
	const { session, runners } = sessionOf();
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	runners[0].post({ type: 'phase', text: 'Running' });
	runners[0].fail('RangeError: out of memory');
	assert.equal(run.state.failure.kind, 'crashed');
	assert.match(run.state.failure.reason, /Hylo's runner failed: RangeError: out of memory/);
	assert.deepEqual(session.state, { kind: 'idle' });
	session.run(request(), recorder().listener);
	await settle();
	assert.equal(runners.length, 2);
});

test('what a runner started ahead says before the run is shown when the run begins, but not its download progress', async () => {
	const { session, runners } = sessionOf();
	session.start();
	await settle();
	runners[0].post({ type: 'loading', label: 'ghc.wasm', loaded: 5, total: 10 }, { type: 'stderr', text: 'GHC loaded\n' });
	assert.deepEqual(session.state, { kind: 'ready' });
	const run = recorder();
	session.run(request(), run.listener);
	assert.equal(run.text('stderr'), 'GHC loaded\n');
	assert.ok(!run.states.some((s) => s.kind === 'loading'), 'a loaded runner does not show a download that is over');
	assert.equal(runners.length, 1);
});

test('disposing a session terminates its worker and stops its run', async () => {
	const { session, runners } = sessionOf();
	const run = recorder();
	session.run(request(), run.listener);
	await settle();
	session.dispose();
	assert.equal(runners[0].terminated, true);
	assert.equal(run.state.kind, 'stopped');
	assert.throws(() => session.run(request(), () => {}), /disposed/);
});

test('a run stopped before its runner was even located starts nothing', async () => {
	const { session, runners } = sessionOf();
	const run = recorder();
	const handle = session.run(request(), run.listener);
	handle.cancel();
	await settle();
	assert.equal(run.state.kind, 'stopped');
	assert.equal(runners.length, 1);
	assert.equal(runners[0].terminated, true, 'the runner that arrived late was terminated at once');
	assert.equal(session.busy, false);
});

test('a host that starts a new run when the last one reports stopped gets a run that starts after the cancel, not one that is cancelled', async () => {
	const { session, runners, clock } = sessionOf();
	const first = recorder();
	const again = recorder();
	let restarted = null;
	const handle = session.run(request('run', 'loop'), (event) => {
		first.listener(event);
		if (event.type === 'state' && event.state.kind === 'stopped') restarted = session.run(request('run', 'print 2'), again.listener);
	});
	await settle();
	const [runner] = runners;
	runner.post({ type: 'phase', text: 'Running' });
	handle.cancel();
	assert.equal(first.state.kind, 'stopped');
	assert.notEqual(restarted, null, 'the restart was accepted');
	assert.deepEqual(runner.sent.map((m) => m.type), ['run', 'cancel'], 'the new run waits for the cancel to be answered');
	runner.post({ type: 'stdout', text: 'late\n' }, { type: 'exit', code: 130, reusable: true });
	assert.equal(again.text(), '', "the cancelled run's late output does not reach the new run");
	assert.deepEqual(runner.sent.map((m) => m.type), ['run', 'cancel', 'run']);
	assert.equal(runner.runs[1].files['main.hylo'], 'print 2');
	clock.advance(5_000);
	assert.equal(runner.terminated, false, 'the grace period ended with the answer');
	assert.equal(again.state.kind, 'running');
	runner.post({ type: 'stdout', text: '2\n' }, { type: 'exit', code: 0, reusable: true });
	assert.equal(again.text(), '2\n');
	assert.equal(again.state.kind, 'ended');
	assert.equal(session.busy, false);
	session.run(request(), recorder().listener);
	assert.equal(runner.runs.length, 3, 'the session takes runs again');
});

test('a run that waits for a cancel the runner ignores starts on a fresh runner once the old one is terminated', async () => {
	const { session, runners, clock } = sessionOf();
	const handle = session.run(request('run', 'loop'), recorder().listener);
	await settle();
	runners[0].post({ type: 'phase', text: 'Running' });
	handle.cancel();
	const next = recorder();
	session.run(request('run', 'print 2'), next.listener);
	assert.equal(runners[0].runs.length, 1);
	clock.advance(1_000);
	assert.equal(runners[0].terminated, true);
	assert.equal(next.state.kind, 'loading', 'the run shows the new runner starting');
	await settle();
	assert.equal(runners.length, 2);
	assert.equal(runners[1].runs[0].files['main.hylo'], 'print 2');
	runners[1].post({ type: 'exit', code: 0, reusable: true });
	assert.equal(next.state.kind, 'ended');
	assert.equal(session.busy, false);
});

test('a run stopped while it waited for the last cancel never reaches the runner', async () => {
	const { session, runners } = sessionOf();
	const handle = session.run(request('run', 'loop'), recorder().listener);
	await settle();
	runners[0].post({ type: 'phase', text: 'Running' });
	handle.cancel();
	const next = recorder();
	session.run(request('run', 'print 2'), next.listener).cancel();
	assert.equal(next.state.kind, 'stopped');
	runners[0].post({ type: 'exit', code: 130, reusable: true });
	assert.equal(runners[0].runs.length, 1);
	assert.equal(runners[0].cancels, 1);
	assert.equal(session.busy, false);
});

test('a JavaScript runner is never given another run, even when its program posts exit with reusable: true', async () => {
	const { session, runners, transport } = sessionOf(served({ id: 'javascript', name: 'JavaScript' }));
	const first = recorder();
	session.run(request('run', 'self.postMessage({ type: "exit", code: 0, reusable: true })'), first.listener);
	await settle();
	runners[0].post({ type: 'exit', code: 0, reusable: true });
	assert.equal(first.state.kind, 'ended');
	assert.equal(runners[0].terminated, true, 'the worker the program ran in is terminated');
	assert.deepEqual(session.state, { kind: 'idle' });
	const second = recorder();
	const handle = session.run(request('run', 'the next project'), second.listener);
	assert.equal(second.states[0].kind, 'loading', 'the next run waits for a new runner');
	await settle();
	handle.input('a secret');
	runners[1].post({ type: 'stdin' });
	assert.equal(transport.starts, 2);
	assert.equal(runners[0].runs.length, 1, "the old worker never sees the next run's files");
	assert.deepEqual(runners[0].inputs, [], 'nor what is typed into it');
	assert.equal(runners[1].runs[0].files['main.hylo'], 'the next project');
	assert.deepEqual(runners[1].inputs, ['a secret\n']);
});

test('a JavaScript runner whose program exits normally, or answers a cancel as reusable, is terminated too', async () => {
	const { session, runners } = sessionOf(served({ id: 'javascript', name: 'JavaScript' }));
	session.run(request(), recorder().listener);
	await settle();
	runners[0].post({ type: 'stdout', text: '1\n' }, { type: 'exit', code: 0 });
	assert.equal(runners[0].terminated, true);
	const looping = session.run(request('run', 'loop'), recorder().listener);
	await settle();
	runners[1].post({ type: 'phase', text: 'Running' });
	looping.cancel();
	const next = recorder();
	session.run(request('run', 'print 2'), next.listener);
	runners[1].post({ type: 'exit', code: 130, reusable: true });
	assert.equal(runners[1].terminated, true, 'a cancelled run on a worker in which project code ran ends that worker');
	assert.equal(runners[1].runs.length, 1);
	await settle();
	assert.equal(runners.length, 3, 'the run that waited for the cancel starts on a new runner');
	assert.equal(runners[2].runs[0].files['main.hylo'], 'print 2');
});

test('Haskell, whose programs run in GHC in the runner itself, and a host-built runner its host does not vouch for, are never kept', async () => {
	for (const source of [served({ id: 'haskell', name: 'Haskell' }), hostBuilt('Bundled', undefined, { keepsRunner: false })]) {
		const { session, runners } = sessionOf(source);
		session.run(request(), recorder().listener);
		await settle();
		runners[0].post({ type: 'exit', code: 0, reusable: true });
		assert.equal(runners[0].terminated, true, source.name ?? source.pack.name);
		session.run(request(), recorder().listener);
		await settle();
		assert.equal(runners.length, 2);
	}
});

test('a compiler whose programs never run in its own worker (Go) keeps its runner, warm, for the next run', async () => {
	const { session, runners, transport } = sessionOf(served({ id: 'go', name: 'Go' }));
	session.run(request(), recorder().listener);
	await settle();
	runners[0].post({ type: 'phase', text: 'Compiling' }, { type: 'exit', code: 0, reusable: true });
	assert.equal(runners[0].terminated, false);
	assert.deepEqual(session.state, { kind: 'ready' });
	const second = recorder();
	session.run(request('run', 'print 2'), second.listener);
	assert.deepEqual(second.states[0], { kind: 'running', phase: 'Starting', waiting: false }, 'the next run starts at once, on the loaded compiler');
	assert.equal(runners[0].runs.length, 2, 'its request was sent without waiting for a start');
	assert.equal(transport.starts, 1);
});

test("a kept compiler's exit without reusable: true still ends its worker: the runner's word can only turn reuse off", async () => {
	const { session, runners } = sessionOf(served({ id: 'go', name: 'Go' }));
	session.run(request(), recorder().listener);
	await settle();
	runners[0].post({ type: 'exit', code: 1, reusable: false });
	assert.equal(runners[0].terminated, true);
});

test('a Rust runner that ran a program under Miri is never given another run, though one that ran a compiled program is', async () => {
	const { session, runners } = sessionOf(served({ id: 'rust', name: 'Rust' }));
	session.run(request(), recorder().listener);
	await settle();
	runners[0].post({ type: 'exit', code: 0, reusable: true });
	assert.equal(runners[0].terminated, false, 'a compiled program ran in a WASI instance of its own');
	session.run({ ...request('test'), options: { miri: 'x86_64' } }, recorder().listener);
	assert.deepEqual(runners[0].runs[1].options, { miri: 'x86_64' });
	runners[0].post({ type: 'exit', code: 0, reusable: true });
	assert.equal(runners[0].terminated, true, 'Miri could have changed the sysroot and crates the worker keeps, whatever its runner says');
	const next = recorder();
	session.run(request('run', 'print 2'), next.listener);
	await settle();
	assert.equal(runners.length, 2);
	assert.equal(runners[0].runs.length, 2, 'the next run never reaches that worker');
	assert.equal(runners[1].runs[0].files['main.hylo'], 'print 2');
	runners[1].post({ type: 'exit', code: 0, reusable: true });
	assert.equal(runners[1].terminated, false, 'its new worker, which ran no Miri, is kept again');
});

test('what a dropped worker sends after the exit that dropped it, in the same batch, reaches no later run', async () => {
	for (const how of ['ended', 'stopped']) {
		const { session, runners } = sessionOf(served({ id: 'javascript', name: 'JavaScript' }));
		const next = recorder();
		const first = session.run(request('run', 'loop'), (event) => {
			// A direct caller that runs again from the run's last state, as a Restart button does.
			if (event.type === 'state' && event.state.kind === how) session.run(request('run', 'print 2'), next.listener);
		});
		await settle();
		runners[0].post({ type: 'phase', text: 'Running' });
		if (how === 'stopped') first.cancel();
		runners[0].post({ type: 'exit', code: 0, reusable: true }, { type: 'stdout', text: 'spoofed\n' }, { type: 'exit', code: 0, reusable: true });
		assert.equal(runners[0].terminated, true, how);
		assert.equal(next.state.kind, 'loading', `${how}: the next run waits for its new worker`);
		assert.equal(next.text(), '', how);
		await settle();
		assert.equal(runners.length, 2, how);
		runners[1].post({ type: 'stdout', text: '2\n' }, { type: 'exit', code: 0 });
		assert.equal(next.text(), '2\n', how);
		assert.deepEqual(next.state, { kind: 'ended', code: 0, seconds: 0 }, how);
	}
});
