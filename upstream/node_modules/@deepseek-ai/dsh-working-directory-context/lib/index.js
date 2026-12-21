import z from "@deepseek-ai/schemastery";
import { scopeOf } from "@deepseek-ai/dsh-scope";
import { WorkingDirectoryError } from "@deepseek-ai/dsh-working-directory";
//#region lib/types/index.js
/**
* Session directory validation and scoped working-directory context.
* @module @deepseek-ai/dsh-working-directory-context
*/
/** Cordis plugin name. */
const name = "working-directory-context";
/** The prompt registry that carries the entry, and the owner of the directory it names. */
const inject = ["systemPrompt", "workingDirectory"];
/** Directory context settings for the Host or a preset. */
const Config = z.object({ required: z.boolean().default(true) });
/** Runtime-context entry name. */
const CONTEXT = "working-directory:current";
/**
* Name the Session's directory or the selected execution host's directory when the model cannot switch hosts.
* The Host validates the local directory through `ctx.workingDirectory.ensure` before assembly, which may commit
* a recovery. It restores the literal entry after other listeners run, before optional context is suppressed.
* @param ctx - plugin context. Disposing the validation listener fails an assembly in progress with
*   `WorkingDirectoryError` `WORKING_DIRECTORY_UNAVAILABLE`.
* @param config - a scoped `required: false` overrides visibility and leaves validation to the Host.
*/
function apply(ctx, config) {
	const required = config?.required !== false;
	const text = (agent) => {
		let directory = ctx.workingDirectory.get(agent.session);
		if (ctx.get("toolExecHosts")?.allowHostSwitch === false) directory = ctx.workingDirectory.host(agent.session)?.cwd ?? directory;
		return `Current working directory: ${JSON.stringify(directory)}.`;
	};
	ctx.systemPrompt.context({
		name: CONTEXT,
		order: ctx.systemPrompt.getContextOrder("WORKING_DIRECTORY"),
		required,
		interpolate: false,
		text: ({ agent }) => agent === void 0 ? "" : text(agent)
	});
	if (!required && scopeOf(ctx) !== void 0) return;
	const lifecycle = new AbortController();
	ctx.effect(() => () => {
		lifecycle.abort(new WorkingDirectoryError("working-directory context disposed", "WORKING_DIRECTORY_UNAVAILABLE"));
	});
	ctx.on("system-prompt/assemble", async (_assembly, { agent, signal }, next) => {
		if (agent === void 0) return next();
		await ctx.workingDirectory.ensure(agent, signal);
		const assembly = await next();
		lifecycle.signal.throwIfAborted();
		const entry = assembly.contexts.find((candidate) => candidate.name === CONTEXT);
		if (entry === void 0) assembly.contexts.unshift({
			name: CONTEXT,
			text: text(agent),
			interpolate: false
		});
		else {
			entry.text = text(agent);
			entry.interpolate = false;
		}
		return assembly;
	}, { prepend: true });
}
//#endregion
export { Config, apply, inject, name };
