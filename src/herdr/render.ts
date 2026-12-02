import type { KeybindingHints, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { agentDisplayName, type TabInfo } from "./client.ts";
import type { AgentInfo, AgentStatus, PaneInfo, WorkspaceInfo } from "../types.ts";

type RenderCallContext = { lastComponent?: unknown };
type RenderResultContext = KeybindingHints & {
	args?: Record<string, unknown>;
	state: Record<string, unknown>;
};

function statusDot(theme: Theme, status: AgentStatus): string {
	switch (status) {
		case "blocked":
			return theme.fg("warning", "●");
		case "working":
			return theme.fg("accent", "●");
		case "done":
			return theme.fg("success", "●");
		case "idle":
			return theme.fg("muted", "○");
		default:
			return theme.fg("dim", "·");
	}
}

export function renderHerdrCall(
	args: Record<string, unknown>,
	theme: Theme,
	context: RenderCallContext,
): Text {
	const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);

	let text = theme.fg("toolTitle", theme.bold("herdr "));
	text += theme.fg("accent", typeof args.action === "string" && args.action ? args.action : "?");
	if (typeof args.workspace === "string" && args.workspace) text += theme.fg("muted", ` ${args.workspace}`);
	if (typeof args.tab === "string" && args.tab) text += theme.fg("muted", ` ${args.tab}`);
	if (typeof args.scope === "string" && args.scope) text += theme.fg("dim", ` scope=${args.scope}`);
	if (typeof args.pane === "string" && args.pane) text += theme.fg("muted", ` ${args.pane}`);
	if (typeof args.agent === "string" && args.agent) text += theme.fg("muted", ` ${args.agent}`);
	if (Array.isArray(args.panes) && args.panes.length) text += theme.fg("muted", ` ${args.panes.join(",")}`);
	if (typeof args.moveTo === "string" && args.moveTo) text += theme.fg("dim", ` › ${args.moveTo}`);
	if (typeof args.direction === "string" && args.direction) text += theme.fg("dim", ` › ${args.direction}`);
	if (typeof args.zoom === "string" && args.zoom) text += theme.fg("dim", ` › zoom=${args.zoom}`);
	if (typeof args.command === "string" && args.command) text += theme.fg("dim", ` › ${args.command}`);
	if (typeof args.newPane === "string" && args.newPane) text += theme.fg("muted", ` ${args.newPane}`);
	if (typeof args.label === "string" && args.label) text += theme.fg("muted", ` “${args.label}”`);
	if (typeof args.title === "string" && args.title) text += theme.fg("muted", ` “${args.title}”`);
	if (typeof args.branch === "string" && args.branch) text += theme.fg("dim", ` branch=${args.branch}`);
	if (typeof args.path === "string" && args.path) text += theme.fg("dim", ` ${args.path}`);
	if (typeof args.match === "string" && args.match) text += theme.fg("dim", ` › ${args.match}`);
	if (typeof args.status === "string" && args.status) text += theme.fg("dim", ` › ${args.status}`);
	if (Array.isArray(args.statuses) && args.statuses.length) text += theme.fg("dim", ` › ${args.statuses.join("|")}`);
	if (typeof args.mode === "string" && args.mode) text += theme.fg("dim", ` ${args.mode}`);
	if (typeof args.text === "string" && args.text) text += theme.fg("dim", ` › \"${args.text}\"`);
	if (typeof args.keys === "string" && args.keys) text += theme.fg("dim", ` › ${args.keys}`);

	component.setText(text);
	return component;
}

export function renderHerdrResult(
	result: { content?: Array<{ type: string; text?: string }>; details?: unknown },
	{ expanded, isPartial }: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	context: RenderResultContext,
): Text {
	const details = result.details as Record<string, unknown> | undefined;
	const state = context.state as { watchElapsed?: number };
	if (context.args?.action === "watch") {
		if (isPartial) {
			state.watchElapsed = typeof details?.elapsed === "number" ? details.elapsed : 0;
			const pane = String(details?.pane || context.args?.pane || "?");
			return new Text(
				theme.fg("warning", `◌ watching ${pane}`) + theme.fg("dim", ` (${state.watchElapsed}s)`),
				0,
				0,
			);
		}
		delete state.watchElapsed;
	}
	if (!details) {
		const content = result.content?.[0];
		return new Text(content?.type === "text" && content.text ? content.text : "", 0, 0);
	}

	switch (details.action) {
		case "current": {
			const pane = details.pane as PaneInfo;
			return new Text(theme.fg("accent", `◎ ${pane.label || pane.pane_id}`), 0, 0);
		}
		case "pane_rename": {
			const pane = details.pane as PaneInfo;
			return new Text(theme.fg("accent", `✎ ${String(details.alias || pane.pane_id)}`) + theme.fg("dim", ` › ${pane.label || "renamed"}`), 0, 0);
		}
		case "pane_split": {
			let text = theme.fg("accent", `▥ ${String(details.newPane || details.newPaneId)}`);
			text += theme.fg("dim", ` ‹ ${String(details.direction)} from ${String(details.pane)}`);
			return new Text(text, 0, 0);
		}
		case "run": {
			let text = theme.fg("success", `▶ ${String(details.pane)}`);
			text += theme.fg("dim", ` › ${String(details.command)}`);
			return new Text(text, 0, 0);
		}
		case "read": {
			let text = theme.fg("accent", `📄 ${String(details.pane)}`);
			if (!expanded && result.content?.some((block) => block.type === "text" && block.text)) {
				text += theme.fg("dim", ` (${context.keyHint("app.tools.expand", "to expand")})`);
			}
			if (expanded) {
				const content = result.content?.[0];
				if (content?.type === "text" && content.text) {
					const outputLines = content.text.split("\n").slice(0, 40);
					text += "\n" + outputLines.map((line: string) => theme.fg("dim", line)).join("\n");
				}
			}
			return new Text(text, 0, 0);
		}
		case "watch": {
			let text = theme.fg("success", `✓ ${String(details.pane)}`);
			text += theme.fg("dim", ` › ${String(details.matchedLine)}`);
			if (typeof details.elapsed === "number") text += theme.fg("muted", ` (took ${details.elapsed}s)`);
			return new Text(text, 0, 0);
		}
		case "wait_agent": {
			const panes = Array.isArray(details.panes) && details.panes.length ? details.panes : details.pane ? [details.pane] : [];
			const statuses = Array.isArray(details.statuses) && details.statuses.length
				? details.statuses
				: details.status
					? [details.status]
					: [];
			let text = theme.fg("success", `◎ ${panes.join(", ")}`);
			if (statuses.length) text += theme.fg("dim", ` › ${statuses.join("|")}`);
			if (typeof details.mode === "string") text += theme.fg("muted", ` (${details.mode})`);
			return new Text(text, 0, 0);
		}
		case "send": {
			const desc = [details.text && `"${String(details.text)}"`, details.keys].filter(Boolean).join(" + ");
			return new Text(theme.fg("accent", `⏎ ${String(details.pane)} › ${desc}`), 0, 0);
		}
		case "stop": {
			return new Text(theme.fg("warning", `■ ${String(details.pane)}`), 0, 0);
		}
		case "pane_get": {
			const pane = details.pane as PaneInfo;
			return new Text(theme.fg("accent", `◎ ${String(details.alias || pane.label || pane.pane_id)}`), 0, 0);
		}
		case "pane_layout": {
			return new Text(theme.fg("accent", `▦ layout ${String(details.paneId)}`), 0, 0);
		}
		case "pane_zoom": {
			return new Text(theme.fg("accent", `⬚ zoom ${String(details.zoom)} ${String(details.paneId)}`), 0, 0);
		}
		case "pane_move": {
			return new Text(theme.fg("accent", `⇄ ${String(details.alias || details.paneId)} › ${String(details.moveTo)}`), 0, 0);
		}
		case "notify": {
			return new Text(theme.fg("accent", `🔔 ${String(details.title)}`), 0, 0);
		}
		case "worktree_list":
		case "worktree_create":
		case "worktree_open":
		case "worktree_remove": {
			return new Text(theme.fg("accent", `⎇ ${String(details.action)}`), 0, 0);
		}
		case "workspace_create":
		case "workspace_focus":
		case "workspace_rename": {
			const ws = details.workspace as WorkspaceInfo | undefined;
			return new Text(theme.fg("accent", `▣ ${String(ws?.label || ws?.workspace_id || details.workspaceId)}`), 0, 0);
		}
		case "workspace_close": {
			return new Text(theme.fg("warning", `▣ closed ${String(details.workspaceId)}`), 0, 0);
		}
		case "tab_create":
		case "tab_focus":
		case "tab_rename": {
			const tab = details.tab as TabInfo | undefined;
			return new Text(theme.fg("accent", `▤ ${String(tab?.label || tab?.tab_id || details.tabId)}`), 0, 0);
		}
		case "tab_close": {
			return new Text(theme.fg("warning", `▤ closed ${String(details.tabId)}`), 0, 0);
		}
		case "focus": {
			return new Text(theme.fg("accent", `◎ ${String(details.target)}`), 0, 0);
		}
		case "agent_list": {
			const agents = details.agents as AgentInfo[];
			if (!agents?.length) return new Text(theme.fg("dim", "no agents"), 0, 0);
			return new Text(
				agents.map((agent) => `${statusDot(theme, agent.agent_status)} ${theme.fg(agent.focused ? "accent" : "muted", agentDisplayName(agent))} ${theme.fg("dim", agent.agent_status)}`).join("\n"),
				0,
				0,
			);
		}
		case "agent_get": {
			const agent = details.agent as AgentInfo;
			return new Text(`${statusDot(theme, agent.agent_status)} ${theme.fg("accent", agentDisplayName(agent))} ${theme.fg("dim", agent.agent_status)}`, 0, 0);
		}
		case "workspace_list": {
			const workspaces = details.workspaces as WorkspaceInfo[];
			if (!workspaces?.length) return new Text(theme.fg("dim", "no workspaces"), 0, 0);
			const lines = workspaces.map((workspace) => {
				const dot = statusDot(theme, workspace.agent_status);
				const id = theme.fg(workspace.focused ? "accent" : "muted", workspace.workspace_id);
				const extra = [
					workspace.label && workspace.label !== workspace.workspace_id ? workspace.label : null,
					workspace.agent_status !== "unknown" ? workspace.agent_status : null,
				]
					.filter(Boolean)
					.join(" ");
				return `${dot} ${id}${extra ? ` ${theme.fg("dim", extra)}` : ""}`;
			});
			return new Text(lines.join("\n"), 0, 0);
		}
		case "tab_list": {
			const tabs = details.tabs as TabInfo[];
			if (!tabs?.length) return new Text(theme.fg("dim", "no tabs"), 0, 0);
			const lines = tabs.map((tab) => {
				const dot = statusDot(theme, tab.agent_status);
				const id = theme.fg(tab.focused ? "accent" : "muted", tab.tab_id);
				const extra = [
					tab.label && tab.label !== tab.tab_id ? tab.label : null,
					tab.agent_status !== "unknown" ? tab.agent_status : null,
				]
					.filter(Boolean)
					.join(" ");
				return `${dot} ${id}${extra ? ` ${theme.fg("dim", extra)}` : ""}`;
			});
			return new Text(lines.join("\n"), 0, 0);
		}
		case "list": {
			const panes = details.panes as PaneInfo[];
			if (!panes?.length) return new Text(theme.fg("dim", "no panes"), 0, 0);
			const paneAliases = (details.paneAliases || {}) as Record<string, string>;
			const lines = panes.map((pane) => {
				const dot = statusDot(theme, pane.agent_status);
				const label = paneAliases[pane.pane_id]
					? theme.fg("accent", paneAliases[pane.pane_id])
					: theme.fg("muted", pane.pane_id);
				const extra = [pane.agent, pane.agent_status !== "unknown" ? pane.agent_status : null].filter(Boolean).join(" ");
				return `${dot} ${label}${extra ? ` ${theme.fg("dim", extra)}` : ""}`;
			});
			return new Text(lines.join("\n"), 0, 0);
		}
		default: {
			const content = result.content?.[0];
			return new Text(content?.type === "text" && content.text ? content.text : "", 0, 0);
		}
	}
}
