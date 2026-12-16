import { ArrowDown, ArrowUpRight, FileCode, FlaskConical, GitBranch, ListChecks, Settings2, Target } from "lucide-react"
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
          <span>Example · Your review</span>
          <strong>Retry a dropped request once</strong>
        </div>
        <div className="branch-source">
          <GitBranch aria-hidden="true" />
          <code>fix/retry · c62f891</code>
        </div>
        <ul className="branch-paths">
          <li>
            <FlaskConical aria-hidden="true" />
            <div>
              <code>client.test.ts</code>
              <p>Two failed GET attempts. No third request.</p>
              <Status tone="success">Test passed</Status>
            </div>
          </li>
          <li>
            <FileCode aria-hidden="true" />
            <div>
              <code>client.ts</code>
              <p>Could a payment POST run twice?</p>
              <Status tone="warning">Your question</Status>
            </div>
          </li>
        </ul>
        <p className="review-decision"><strong>Your decision</strong> Ask for a payment test before taking the patch.</p>
      </div>
    </figure>
  )
}

function MarketingHero() {
  return (
    <section className="marketing-hero" aria-labelledby="hero-title">
      <div className="hero-copy">
        <h1 id="hero-title">Intelligent work you can <span>entrust, verify and own.</span></h1>
        <p className="hero-lead">
          Run OpenCode in your Cloudflare account. Set the goal and limits, return to the
          same work and check the changes before you put your name on them.
        </p>
        <div className="hero-actions">
          <LinkButton href="/onboarding/" size="touch">Set up Work <span aria-hidden="true">→</span></LinkButton>
          <a className="text-link" href="#how-it-works">See an example <ArrowDown size={16} aria-hidden="true" /></a>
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
        <h2 id="workflow-title" className="text-balance">Would you ship this fix?</h2>
        <p>
          Retrying a dropped request can help a customer load a page. Retrying a payment can charge
          them twice. Give one agent a clear test for both cases.
        </p>
        <a className="text-link" href="#first-task">Try this without a repository <ArrowDown size={16} aria-hidden="true" /></a>
      </div>
      <ol className="workflow-steps">
        <li data-accent="ultramarine">
          <span className="section-number" aria-hidden="true">01</span>
          <div>
            <h3>Set the limits</h3>
            <p>Check your provider, daily budget and command rules in Settings. In a new Work conversation,
              choose <strong>Set up a branch</strong> for a trusted GitHub repository, then
              choose <strong>Save branch</strong>. Checkout waits until you send.</p>
          </div>
        </li>
        <li data-accent="vermilion">
          <span className="section-number" aria-hidden="true">02</span>
          <div>
            <h3>Authorize the request</h3>
            <p>Ask for one retry on a failed GET. Under <strong>Add work order details (optional)</strong>,
              require a test that a payment POST is sent only once. Choose <strong>Send request</strong> to
              start checkout and use your provider. Inspect commands before approving them.</p>
          </div>
        </li>
        <li data-accent="yellow">
          <span className="section-number" aria-hidden="true">03</span>
          <div>
            <h3>Come back to the same work</h3>
            <p>Reopen the conversation to check progress or answer a question. If you lose the connection,
              check the turn before sending again. A stopped container can restore the last successful
              checkpoint. A crash can lose newer changes.</p>
          </div>
        </li>
        <li data-accent="pink">
          <span className="section-number" aria-hidden="true">04</span>
          <div>
            <h3>Check the exact change</h3>
            <p>Ask the agent to commit locally. Open <strong>Review workspace</strong> and compare the diff
              and recorded checks with that commit and tree. Missing the POST test? Ask for it and review
              the new revision. Choose <strong>Download patch</strong> when satisfied.</p>
          </div>
        </li>
      </ol>
    </section>
  )
}

function Controls() {
  return (
    <section id="limits" className="control-section" aria-labelledby="control-title">
      <div>
        <h2 id="control-title" className="text-balance">Set limits before you send.</h2>
        <p>
          Your operator sets the outer limits. Within them, authorized users can adjust the agent’s
          settings. Use trusted repositories and collaborators because code in the workspace can
          access provider credentials.
        </p>
        <LinkButton href="/settings/" variant="outline">Explore settings <span aria-hidden="true">→</span></LinkButton>
      </div>
      <dl className="control-list">
        <div data-accent="ultramarine">
          <dt>Choose a provider</dt>
          <dd>Use a supported API key without an OpenCode account. Your provider handles billing.</dd>
        </div>
        <div data-accent="vermilion">
          <dt>Control commands and Internet access</dt>
          <dd>Choose which commands require approval. Restrict Internet access where the runtime supports it.</dd>
        </div>
        <div data-accent="yellow">
          <dt>Limit new work</dt>
          <dd>A daily budget can block new requests. Work already running can still exceed it.</dd>
        </div>
        <div data-accent="pink">
          <dt>Keep publication separate</dt>
          <dd>Connecting GitHub for metadata in Settings doesn’t grant code access. Private checkout, sync and draft
            pull requests need the separate code and publish connection for that agent. You can review a patch without publishing it.</dd>
        </div>
      </dl>
    </section>
  )
}

function SavedGoal() {
  return (
    <section id="saved-goal" className="marketing-section harness-section" aria-labelledby="goal-title">
      <div>
        <h2 id="goal-title" className="text-balance">Save a goal before you commit to a run.</h2>
        <p>
          For a simple request, go straight to Work. When a decision is still open, use <strong>Saved goal</strong> to
          record your criteria, constraints and spending ceiling. Keep the ID to resume the plan in the same
          workspace and agent. Saving starts no work.
        </p>
        <a className="text-link" href={repository + "/blob/main/docs/objectives.md"}>
          Saved goal guide <ArrowUpRight size={16} aria-hidden="true" />
        </a>
      </div>
      <div className="harness-instructions">
        <h3>Optional · One text response</h3>
        <p>Where enabled, the verified creator who still owns the workspace can
          review the revision and reservation, then choose <strong>Request response</strong> for
          one attempt. Work keeps the request and reply. No tools run.</p>
        <p>Once the cost settles, compare the current reply with your criteria and record why
          you accept or refuse it. Use a separate Work request for code changes.</p>
      </div>
    </section>
  )
}

function Harness() {
  return (
    <details id="harness" className="harness-instructions">
      <summary>Optional branch access over MCP</summary>
      <p>For a coding harness, the operator must qualify the runtime images, enable pinned starts
        and issue a scoped branch grant. The token cannot approve commands or publish changes.</p>
      <p>Save the token in your client’s secret store and replace the example hostname.</p>
      <pre><code>{`codex mcp add aboiteau-branches \\
  --url https://your-worker.example.com/mcp/branches \\
  --bearer-token-env-var ABOITEAU_BRANCH_TOKEN`}</code></pre>
      <p>Check your assigned scope with <code>list_branches</code> and reconnect with <code>branch_status</code>.</p>
      <a className="text-link" href={branchGuide}>
        Branch client guide <ArrowUpRight size={16} aria-hidden="true" />
      </a>
    </details>
  )
}

export function MarketingPage() {
  return (
    <>
      <SiteHeader page="home" />
      <main id="main" className="marketing-main">
        <MarketingHero />
        <nav className="marketing-principles" aria-label="Explore Aboiteau">
          <a href="#how-it-works">
            <ListChecks aria-hidden="true" /><strong>Review a change</strong>
            <span>Follow one fix from request to patch.</span>
          </a>
          <a href="#limits">
            <Settings2 aria-hidden="true" /><strong>Set boundaries</strong>
            <span>Choose what needs your approval.</span>
          </a>
          <a href="#saved-goal">
            <Target aria-hidden="true" /><strong>Save a goal</strong>
            <span>Return to an open decision by ID.</span>
          </a>
        </nav>
        <TaskWorkflow />
        <Controls />
        <SavedGoal />
        <section id="first-task" className="marketing-section marketing-start" aria-labelledby="start-title">
          <h2 id="start-title" className="text-balance">Try it without a repository.</h2>
          <p>Sign in on a configured deployment and choose a provider. Ask for a small script
            that simulates GET and POST retries. Check the attempt counts yourself.</p>
          <LinkButton href="/onboarding/" size="touch">Set up Work <span aria-hidden="true">→</span></LinkButton>
          <a className="text-link" href={deploymentGuide}>Read the deployment guide <span aria-hidden="true">↗</span></a>
        </section>
        <Harness />
      </main>
      <SiteFooter />
    </>
  )
}
