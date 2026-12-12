import type { ReactNode } from "react"
import { ArrowDown, GitBranch, MessageSquare, Monitor, Terminal } from "lucide-react"
import { LinkButton, Logo, Status } from "@aboiteau/ui"
import { SiteFooter, SiteHeader } from "./shared/site-header"

/** One agent turn in the illustrative thread; the avatar and name never vary. */
function StoryAgent({ children }: { children: ReactNode }) {
  return (
    <div className="story-person">
      <span className="story-avatar agent">
        <Logo variant="mono" />
      </span>
      <div>
        <strong>Aboiteau</strong>
        {children}
      </div>
    </div>
  )
}

function MarketingHero() {
  return (
    <section className="marketing-hero" aria-labelledby="hero-title">
      <div className="hero-copy">
        <h1 id="hero-title" className="text-balance">
          Coding work <span>outlasts the session.</span>
        </h1>
        <div className="hero-lead space-y-3">
          <p>
            Aboiteau is an operator-owned coding-agent execution service. Ask from Slack or the
            workspace, and the agent runs in your own account.
          </p>
          <p>
            Come back to the same conversation and files, follow the work, and review before
            publishing.
          </p>
        </div>
        <div className="hero-actions">
          <LinkButton href="/onboarding/" size="touch">
            Get started <span aria-hidden="true">→</span>
          </LinkButton>
          <a className="text-link" href="#how-it-works">
            See the workflow <ArrowDown size={16} aria-hidden="true" />
          </a>
        </div>
        <p className="hero-note">Slack is the first connector.</p>
      </div>
      <figure className="hero-story">
        <figcaption className="story-caption">
          <span>Fixing a failing build</span>
          <span>Illustrative example</span>
        </figcaption>
        <div className="story-thread">
          <div className="story-person">
            <span className="story-avatar" aria-hidden="true">Y</span>
            <div>
              <strong>You</strong>
              <p>Fix the build failure and add a regression test.</p>
            </div>
          </div>
          <StoryAgent>
            <p>I fixed the config check and committed it with a regression test.</p>
          </StoryAgent>
          <div className="story-person">
            <span className="story-avatar" aria-hidden="true">Y</span>
            <div>
              <strong>You, later</strong>
              <p>Run that regression test again before I review the change.</p>
            </div>
          </div>
          <div className="story-tools">
            <span><GitBranch size={15} aria-hidden="true" /> Saved workspace restored</span>
          </div>
          <StoryAgent>
            <p>The regression test passed on the same branch.</p>
            <Status tone="success">Turn complete</Status>
          </StoryAgent>
        </div>
      </figure>
    </section>
  )
}

function TaskWorkflow() {
  return (
    <section
      id="how-it-works"
      className="marketing-section workflow-section"
      aria-labelledby="workflow-title"
    >
      <div className="marketing-section-intro">
        <h2 id="workflow-title" className="text-balance">
          From a task to a change you can review
        </h2>
        <p>
          Aboiteau saves workspace files and OpenCode state after a turn settles. When the
          runtime starts again, the next turn can pick up from that saved state.
        </p>
      </div>
      <ol className="workflow-steps">
        <li data-accent="ultramarine">
          <span className="section-number" aria-hidden="true">01</span>
          <div>
            <h3>Give the agent a task</h3>
            <p>
              Start in an empty workspace or pick a GitHub repository and base branch for the
              conversation.
            </p>
          </div>
        </li>
        <li data-accent="vermilion">
          <span className="section-number" aria-hidden="true">02</span>
          <div>
            <h3>Follow progress and give input</h3>
            <p>
              See what’s queued or running in Work. Answer questions, decide on approval
              requests, and reopen the conversation when you’re ready to continue.
            </p>
          </div>
        </li>
        <li data-accent="yellow">
          <span className="section-number" aria-hidden="true">03</span>
          <div>
            <h3>Review the result</h3>
            <p>
              For a repository task, open Review to see the observed commit and which recorded
              checks match it. Export a patch or publish a draft pull request when the reviewed
              revision is ready.
            </p>
          </div>
        </li>
      </ol>
    </section>
  )
}

export function MarketingPage() {
  return (
    <>
      <SiteHeader page="home" />
      <main id="main" className="marketing-main">
        <MarketingHero />

        <section className="marketing-principles" aria-label="Ways to work with Aboiteau">
          <p>
            <MessageSquare aria-hidden="true" />
            <strong>Slack</strong>
            <span>
              Message Aboiteau in a thread or DM. Follow turns and approve requests without
              leaving the conversation.
            </span>
          </p>
          <p>
            <Monitor aria-hidden="true" />
            <strong>Work</strong>
            <span>Start a conversation, follow progress, and open Review.</span>
          </p>
          <p>
            <Terminal aria-hidden="true" />
            <strong>HTTP API</strong>
            <span>Submit turns and stream events from your own tools.</span>
          </p>
        </section>

        <TaskWorkflow />

        <section className="control-section" aria-labelledby="control-title">
          <div>
            <h2 id="control-title" className="text-balance">Review your agent’s settings</h2>
            <p>
              Choose your defaults and check what the agent can do before you hand off a task.
            </p>
            <LinkButton href="/settings/" variant="outline">
              Explore settings <span aria-hidden="true">→</span>
            </LinkButton>
          </div>
          <dl className="control-list">
            <div data-accent="ultramarine">
              <dt>Choose the model</dt>
              <dd>Bring your own API key and choose a model from your provider.</dd>
            </div>
            <div data-accent="vermilion">
              <dt>Review command rules</dt>
              <dd>Check which shell commands run, ask for approval, or are blocked.</dd>
            </div>
            <div data-accent="yellow">
              <dt>Check your daily budget</dt>
              <dd>The budget governs new turns. A running turn can exceed it.</dd>
            </div>
            <div data-accent="pink">
              <dt>Track usage</dt>
              <dd>See reported spend and amounts reserved for active work.</dd>
            </div>
          </dl>
        </section>

        <section className="marketing-section marketing-start" aria-labelledby="start-title">
          <h2 id="start-title" className="text-balance">Set up your workspace</h2>
          <p>
            Sign in to Aboiteau, connect a model provider and open a conversation. Your agent starts work when you send the first request.
          </p>
          <LinkButton href="/onboarding/" size="touch">
            Get started <span aria-hidden="true">→</span>
          </LinkButton>
          <a
            className="text-link"
            href="https://github.com/chester-hill-solutions/cf-opencode#readme"
          >
            Read the deployment guide <span aria-hidden="true">↗</span>
          </a>
        </section>
      </main>
      <SiteFooter />
    </>
  )
}
