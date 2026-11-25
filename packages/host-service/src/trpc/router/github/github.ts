import {
	PullRequestReadError,
	readPullRequestDetail,
	pullRequestNodeId as sharedPullRequestNodeId,
} from "@superset/shared/pull-request-detail";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure, router } from "../../index";
import { githubRequestError } from "../workspace-creation/shared/github-search";
import { createGithubWorkItemLoader } from "./work-item";

const loadWorkItem = createGithubWorkItemLoader();

export const githubRouter = router({
	/** A pull request or issue at a glance, for a chip's hover card. */
	getWorkItem: protectedProcedure
		.input(
			z.object({
				owner: z.string().min(1),
				repo: z.string().min(1),
				kind: z.enum(["pr", "issue"]),
				number: z.number().int().positive(),
			}),
		)
		.query(async ({ ctx, input }) => {
			try {
				return await loadWorkItem(await ctx.github(), input);
			} catch (error) {
				throw githubRequestError(error, ctx.credentials);
			}
		}),

	getPRStatus: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				branch: z.string(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			const { data } = await octokit.pulls.list({
				owner: input.owner,
				repo: input.repo,
				head: `${input.owner}:${input.branch}`,
				state: "open",
			});
			return data[0] ?? null;
		}),

	/** @deprecated Use the API's `integration.github.getPullRequestDetail` with `activity: true`, which acts as the viewer. Kept for released clients. */
	getPR: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				pullNumber: z.number(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			const { data } = await octokit.pulls.get({
				owner: input.owner,
				repo: input.repo,
				pull_number: input.pullNumber,
			});
			return data;
		}),

	listPRs: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				state: z.enum(["open", "closed", "all"]).default("open"),
				sort: z
					.enum(["created", "updated", "popularity", "long-running"])
					.default("updated"),
				direction: z.enum(["asc", "desc"]).default("desc"),
				perPage: z.number().min(1).max(100).default(30),
				page: z.number().min(1).default(1),
			}),
		)
		.query(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			const { data } = await octokit.pulls.list({
				owner: input.owner,
				repo: input.repo,
				state: input.state,
				sort: input.sort,
				direction: input.direction,
				per_page: input.perPage,
				page: input.page,
			});
			return data;
		}),

	getRepo: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			const { data } = await octokit.repos.get({
				owner: input.owner,
				repo: input.repo,
			});
			return data;
		}),

	listDeployments: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				environment: z.string().optional(),
				ref: z.string().optional(),
				perPage: z.number().min(1).max(100).default(10),
			}),
		)
		.query(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			const { data } = await octokit.repos.listDeployments({
				owner: input.owner,
				repo: input.repo,
				environment: input.environment,
				ref: input.ref,
				per_page: input.perPage,
			});
			return data;
		}),

	listDeploymentStatuses: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				deploymentId: z.number(),
				perPage: z.number().min(1).max(100).default(10),
			}),
		)
		.query(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			const { data } = await octokit.repos.listDeploymentStatuses({
				owner: input.owner,
				repo: input.repo,
				deployment_id: input.deploymentId,
				per_page: input.perPage,
			});
			return data;
		}),

	/**
	 * New comments on the pull requests this host tracks, since a timestamp.
	 *
	 * Two REST calls per *repository* (issue comments + review comments), not
	 * per pull request: GitHub's `since` filter is repo-scoped, so watching 20
	 * PRs across 2 repos costs 4 requests rather than 40. Comments are then
	 * narrowed to the PR numbers this host actually has rows for.
	 *
	 * The viewer's own comments are dropped — being notified about your own
	 * typing is noise, and it is the single most common complaint about
	 * notifiers like this.
	 */
	listRecentComments: protectedProcedure
		.input(z.object({ since: z.string() }))
		.output(
			z.object({
				comments: z.array(
					z.object({
						id: z.number(),
						prNumber: z.number(),
						repo: z.string(),
						author: z.string(),
						body: z.string(),
						url: z.string(),
						createdAt: z.string(),
						kind: z.enum(["issue", "review"]),
					}),
				),
			}),
		)
		.query(async ({ ctx, input }) => {
			const rows = ctx.db.query.pullRequests.findMany().sync();
			const open = rows.filter((row) => row.state === "open");
			if (open.length === 0) return { comments: [] };

			// Group tracked PR numbers by repo so each repo is polled once.
			const byRepo = new Map<
				string,
				{ owner: string; repo: string; numbers: Set<number> }
			>();
			for (const row of open) {
				const key = `${row.repoOwner}/${row.repoName}`;
				const entry = byRepo.get(key) ?? {
					owner: row.repoOwner,
					repo: row.repoName,
					numbers: new Set<number>(),
				};
				entry.numbers.add(row.prNumber);
				byRepo.set(key, entry);
			}

			const octokit = await ctx.github();
			let viewer = "";
			try {
				viewer = (await octokit.users.getAuthenticated()).data.login ?? "";
			} catch {
				// Without a viewer login the worst case is notifying on your own
				// comment; that is better than failing the whole poll.
			}

			const prNumberFromUrl = (url: string | undefined): number | null => {
				const match = /\/(?:issues|pulls)\/(\d+)(?:$|[?#])/.exec(url ?? "");
				return match ? Number(match[1]) : null;
			};

			const comments: Array<{
				id: number;
				prNumber: number;
				repo: string;
				author: string;
				body: string;
				url: string;
				createdAt: string;
				kind: "issue" | "review";
			}> = [];

			for (const { owner, repo, numbers } of byRepo.values()) {
				const repoLabel = `${owner}/${repo}`;
				const collect = (
					items: Array<Record<string, unknown>>,
					kind: "issue" | "review",
					urlField: string,
				) => {
					for (const item of items) {
						const prNumber = prNumberFromUrl(
							item[urlField] as string | undefined,
						);
						if (prNumber === null || !numbers.has(prNumber)) continue;
						const author =
							(item.user as { login?: string } | null)?.login ?? "";
						if (!author || (viewer && author === viewer)) continue;
						// CI bots comment on every push; a notification per bot
						// comment trains people to ignore the notifications that
						// matter. Humans only.
						if (author.endsWith("[bot]")) continue;
						comments.push({
							id: Number(item.id),
							prNumber,
							repo: repoLabel,
							author,
							// The notification body is a line, not a thread.
							body: String(item.body ?? "").slice(0, 300),
							url: String(item.html_url ?? ""),
							createdAt: String(item.created_at ?? ""),
							kind,
						});
					}
				};

				try {
					const issueComments = await octokit.issues.listCommentsForRepo({
						owner,
						repo,
						since: input.since,
						per_page: 100,
					});
					collect(
						issueComments.data as Array<Record<string, unknown>>,
						"issue",
						"issue_url",
					);
				} catch {
					// One unreachable repo must not sink the rest of the poll.
				}

				try {
					const reviewComments = await octokit.pulls.listReviewCommentsForRepo({
						owner,
						repo,
						since: input.since,
						per_page: 100,
					});
					collect(
						reviewComments.data as Array<Record<string, unknown>>,
						"review",
						"pull_request_url",
					);
				} catch {}
			}

			comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
			return { comments };
		}),

	getUser: protectedProcedure.query(async ({ ctx }) => {
		const octokit = await ctx.github();
		const { data } = await octokit.users.getAuthenticated();
		return data;
	}),

	/**
	 * Everything one pull request view needs.
	 *
	 * Deliberately GraphQL and deliberately live: mergeability, per-viewer
	 * capabilities, reviewer states and whether a check is required exist
	 * nowhere in the synced rows, and a button offered on stale data is a
	 * button that fails when pressed.
	 *
	 * @deprecated Use the API's `integration.github.getPullRequestDetail`, which acts as the viewer. Kept for released clients.
	 */
	getPullRequestDetail: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				pullNumber: z.number(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			try {
				return await readPullRequestDetail(
					{
						graphql: (query, variables) => octokit.graphql(query, variables),
						requestedReviewers: async ({ owner, repo, pullNumber }) =>
							(
								await octokit.pulls.listRequestedReviewers({
									owner,
									repo,
									pull_number: pullNumber,
								})
							).data,
					},
					input,
				);
			} catch (error) {
				throw readError(error);
			}
		}),

	/** @deprecated Use the API's `integration.github.mergePullRequest`, which acts as the viewer. Kept for released clients. */
	mergePR: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				pullNumber: z.number(),
				mergeMethod: z.enum(["merge", "squash", "rebase"]).default("merge"),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			try {
				const { data } = await octokit.pulls.merge({
					owner: input.owner,
					repo: input.repo,
					pull_number: input.pullNumber,
					merge_method: input.mergeMethod,
				});
				return data;
			} catch (error) {
				throw actionRejectionError(error, "GitHub refused the merge.");
			}
		}),

	/** @deprecated Use the API's `integration.github.setPullRequestDraft` with `draft: false`, which acts as the viewer. Kept for released clients. */
	markPullRequestReady: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				pullNumber: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			try {
				const id = await pullRequestNodeId(octokit, input);
				await octokit.graphql(
					`mutation($id: ID!) {
						markPullRequestReadyForReview(input: { pullRequestId: $id }) {
							pullRequest { isDraft }
						}
					}`,
					{ id },
				);
			} catch (error) {
				throw actionRejectionError(
					error,
					"GitHub refused to mark the pull request ready.",
				);
			}
		}),

	/** @deprecated Use the API's `integration.github.updatePullRequestBranch`, which acts as the viewer. Kept for released clients. */
	updatePullRequestBranch: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				pullNumber: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			try {
				await octokit.pulls.updateBranch({
					owner: input.owner,
					repo: input.repo,
					pull_number: input.pullNumber,
				});
			} catch (error) {
				throw actionRejectionError(
					error,
					"GitHub refused to update the branch.",
				);
			}
		}),

	/** @deprecated Use the API's `integration.github.setPullRequestState` with `state: "open"`, which acts as the viewer. Kept for released clients. */
	reopenPullRequest: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				pullNumber: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			try {
				await octokit.pulls.update({
					owner: input.owner,
					repo: input.repo,
					pull_number: input.pullNumber,
					state: "open",
				});
			} catch (error) {
				throw actionRejectionError(
					error,
					"GitHub refused to reopen the pull request.",
				);
			}
		}),

	/** @deprecated Use the API's `integration.github.dequeuePullRequest`, which acts as the viewer. Kept for released clients. */
	dequeuePullRequest: protectedProcedure
		.input(
			z.object({
				owner: z.string(),
				repo: z.string(),
				pullNumber: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const octokit = await ctx.github();
			try {
				const id = await pullRequestNodeId(octokit, input);
				await octokit.graphql(
					`mutation($id: ID!) {
						dequeuePullRequest(input: { id: $id }) {
							mergeQueueEntry { position }
						}
					}`,
					{ id },
				);
			} catch (error) {
				throw actionRejectionError(
					error,
					"GitHub refused to remove the pull request from the queue.",
				);
			}
		}),
});

function readError(error: unknown): unknown {
	return error instanceof PullRequestReadError
		? new TRPCError({ code: error.code, message: error.message })
		: error;
}

async function pullRequestNodeId(
	octokit: {
		graphql: <T>(
			query: string,
			variables: Record<string, unknown>,
		) => Promise<T>;
	},
	input: { owner: string; repo: string; pullNumber: number },
): Promise<string> {
	try {
		return await sharedPullRequestNodeId(
			{ graphql: (query, variables) => octokit.graphql(query, variables) },
			input,
		);
	} catch (error) {
		throw readError(error);
	}
}

/**
 * GitHub rejects pull request actions for conflicts, branch protection,
 * missing reviews and stale heads. Those are states of the PR, not host bugs,
 * so they get a non-500 code (500s page Sentry) and GitHub's own wording,
 * which is the only text that says which of them happened.
 */
export function actionRejectionError(
	error: unknown,
	fallback: string,
): TRPCError {
	if (error instanceof TRPCError) return error;

	const status =
		typeof error === "object" && error !== null && "status" in error
			? Number((error as { status: unknown }).status)
			: null;
	const message =
		error instanceof Error && error.message ? error.message : fallback;

	// GraphQL rejections arrive as errors in a 200 response — no status, but
	// still the PR's state talking (already queued, not in a queue, not draft).
	if (
		status === null &&
		typeof error === "object" &&
		error !== null &&
		"errors" in error
	) {
		return new TRPCError({ code: "BAD_REQUEST", message, cause: error });
	}

	switch (status) {
		// 405 not mergeable (conflicts/draft), 409 head branch moved on.
		case 405:
		case 409:
			return new TRPCError({ code: "CONFLICT", message, cause: error });
		case 401:
			return new TRPCError({ code: "UNAUTHORIZED", message, cause: error });
		case 403:
			return new TRPCError({ code: "FORBIDDEN", message, cause: error });
		case 404:
			return new TRPCError({ code: "NOT_FOUND", message, cause: error });
		case 422:
			return new TRPCError({ code: "BAD_REQUEST", message, cause: error });
		default:
			return new TRPCError({
				code: "INTERNAL_SERVER_ERROR",
				message,
				cause: error,
			});
	}
}
