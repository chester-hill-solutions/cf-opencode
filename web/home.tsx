import { ArrowDown, ArrowUpRight, GitBranch, GitCommitHorizontal, MessageSquare, Monitor, Terminal } from "lucide-react"
import { InkField, LinkButton, Status } from "@aboiteau/ui"
import { SiteFooter, SiteHeader } from "./shared/site-header"

const repository = "https://github.com/chester-hill-solutions/cf-opencode"
const branchGuide = repository + "/blob/main/integrations/harness/README.md"
const deploymentGuide = repository + "#deploy-workers-builds-no-local-docker"

function BranchExample() {
  return (
    <figure className="branch-example" aria-labelledby="branch-caption">
      <InkField />
      <div className="branch-sheet">
        <div id="branch-caption">
          <span>Example · Two branches</span>
          <strong>Recover a dropped connection</strong>
        </div>
        <div className="branch-source">
          <GitCommitHorizontal aria-hidden="true" />
          <code>main</code>
          <span>·</span>
          <code>6a31d8c</code>
        </div>
        <ul className="branch-paths">
          <li>
            <GitBranch aria-hidden="true" />
            <div>
              <code>fix/reconnect</code>
              <p>Retry once and test for duplicate requests.</p>
              <Status tone="success">Test passed</Status>
            </div>
          </li>
          <li>
            <GitBranch aria-hidden="true" />
            <div>
              <code>docs/recovery</code>
              <p>Document how to resume after a disconnect.</p>
              <Status>Awaiting review</Status>
            </div>
          </li>
        </ul>
      </div>
    </figure>
  )
}

function MarketingHero() {
  return (
    <section className="marketing-hero" aria-labelledby="hero-title">
      <div className="hero-copy">
        <h1 id="hero-title">Give every task <span>its own workspace.</span></h1>
        <p className="hero-lead">
          Run OpenCode in your Cloudflare account. Send tasks from your browser or coding harness,
          work on branches in parallel and come back to review each change.
        </p>
        <div className="hero-actions">
          <LinkButton href="/onboarding/" size="touch">Get started <span aria-hidden="true">→</span></LinkButton>
          <a className="text-link" href="#harness">Connect a harness <ArrowDown size={16} aria-hidden="true" /></a>
        </div>
        <a className="text-link operator-link" href={deploymentGuide}>
          Deploy on Cloudflare <ArrowUpRight size={16} aria-hidden="true" />
        </a>
      </div>
      <BranchExample />
    </section>
  )
}

function TaskWorkflow() {
  return (
    <section id="how-it-works" className="marketing-section workflow-section" aria-labelledby="workflow-title">
      <div className="marketing-section-intro">
        <h2 id="workflow-title" className="text-balance">Come back to the same branch.</h2>
        <p>
          After a turn settles, Aboiteau saves workspace files and OpenCode state to R2.
          If the container shuts down, the next turn can restore that checkpoint.
          A crash can still lose work in progress.
        </p>
      </div>
      <ol className="workflow-steps">
        <li data-accent="ultramarine">
          <span className="section-number" aria-hidden="true">01</span>
          <div>
            <h3>Start a branch in Work</h3>
            <p>Choose Set up a branch before sending your first message. Pick a GitHub repository,
              base and working branch. Ask the agent to fix a reconnect bug, add a test and commit the change.</p>
          </div>
        </li>
        <li data-accent="vermilion">
          <span className="section-number" aria-hidden="true">02</span>
          <div>
            <h3>Close your laptop</h3>
            <p>Reopen the conversation in Work to follow the queue, answer questions or decide
              whether a command can run. A task waiting for approval needs your input to continue.</p>
          </div>
        </li>
        <li data-accent="yellow">
          <span className="section-number" aria-hidden="true">03</span>
          <div>
            <h3>Check the exact commit</h3>
            <p>Open Review workspace to see which recorded checks match the commit. Download a patch
              or, when GitHub publishing is configured, open a draft pull request for the reviewed changes.</p>
          </div>
        </li>
      </ol>
    </section>
  )
}

function Harness() {
  return (
    <section id="harness" className="marketing-section harness-section" aria-labelledby="harness-title">
      <div>
        <h2 id="harness-title" className="text-balance">One starting commit. Separate branches.</h2>
        <p>
          Send the reconnect fix and the recovery guide to different workspaces from a single MCP client.
          A scoped branch token can start and inspect assigned tasks. Approvals and publication stay in Work.
        </p>
        <a className="text-link" href={branchGuide}>
          Connect your coding harness <ArrowUpRight size={16} aria-hidden="true" />
        </a>
      </div>
      <div className="harness-instructions">
        <h3>Connect Codex over MCP</h3>
        <p>
          Ask the operator for a branch grant on a deployment with pinned starts enabled.
          Store the token as <code>ABOITEAU_BRANCH_TOKEN</code> in your client’s secret store.
          Replace the example hostname before running this command.
        </p>
        <pre><code>{`codex mcp add aboiteau-branches \\
  --url https://your-worker.example.com/mcp/branches \\
  --bearer-token-env-var ABOITEAU_BRANCH_TOKEN`}</code></pre>
        <p>Check the repository and assigned slots with <code>list_branches</code>.
          Use <code>branch_status</code> to reconnect after an interruption.</p>
      </div>
    </section>
  )
}

function Controls() {
  return (
    <section className="control-section" aria-labelledby="control-title">
      <div>
        <h2 id="control-title" className="text-balance">Decide what the agent can do.</h2>
        <p>
          The operator sets the outer limits. Adjust your agent’s defaults in Settings.
          Use trusted code and collaborators because runtime code can access provider credentials.
        </p>
        <LinkButton href="/settings/" variant="outline">Explore settings <span aria-hidden="true">→</span></LinkButton>
      </div>
      <dl className="control-list">
        <div data-accent="ultramarine">
          <dt>Bring your own API key</dt>
          <dd>Connect a provider and choose a model. Your provider handles billing.</dd>
        </div>
        <div data-accent="vermilion">
          <dt>Set command and network rules</dt>
          <dd>Choose which commands need approval and restrict Internet access where supported.</dd>
        </div>
        <div data-accent="yellow">
          <dt>Limit new work</dt>
          <dd>Set a daily budget and container limit. Work already running can exceed the budget.</dd>
        </div>
        <div data-accent="pink">
          <dt>Schedule a daily task</dt>
          <dd>Give a persistent Work conversation a daily schedule. Pause it, run it now or inspect previous runs.</dd>
        </div>
      </dl>
    </section>
  )
}

export function MarketingPage() {
  return (
    <>
      <SiteHeader page="home" />
      <main id="main" className="marketing-main">
        <MarketingHero />
        <nav className="marketing-principles" aria-label="Ways to use Aboiteau">
          <a href="#how-it-works">
            <Monitor aria-hidden="true" /><strong>Work in the browser</strong>
            <span>Give a task its own branch and review the result.</span>
          </a>
          <a href="#harness">
            <Terminal aria-hidden="true" /><strong>Delegate from a harness</strong>
            <span>Split a change across scoped MCP tasks.</span>
          </a>
          <a href={repository + "#slack-adapter"}>
            <MessageSquare aria-hidden="true" /><strong>Connect Slack <span>· Optional</span></strong>
            <span>Start work and answer approvals in a thread.</span>
          </a>
        </nav>
        <TaskWorkflow />
        <Controls />
        <Harness />
        <section className="marketing-section marketing-start" aria-labelledby="start-title">
          <h2 id="start-title" className="text-balance">Try a task without a repository.</h2>
          <p>
            Sign in on a configured deployment, connect a provider and choose a model.
            Open a new conversation and ask “Write a small script that counts duplicate lines.
            Test it with a sample file.” Work starts when you send the request.
          </p>
          <LinkButton href="/onboarding/" size="touch">Get started <span aria-hidden="true">→</span></LinkButton>
          <a className="text-link" href={deploymentGuide}>Read the deployment guide <span aria-hidden="true">↗</span></a>
        </section>
      </main>
      <SiteFooter />
    </>
  )
}
