// otto/mamoru#473: the footer links open pages, not dialogs. Same top bar and footer as Portfolio and Stats.
import { useNavigate } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { useSession } from '../api/queries.ts'
import { FeedbackFlow, feedbackCopy, type FeedbackStart } from '../components/feedback-dialog.tsx'
import { HowItWorks, howCopy } from '../components/how-it-works.tsx'
import { TopNav } from '../components/nav.tsx'
import { SiteFooter } from '../components/site-footer.tsx'

function FooterPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="page info-page">
      <title>{`Mamoru · ${title}`}</title>
      <TopNav />
      <h1 className="info-title">{title}</h1>
      <div className="info-body">{children}</div>
      <SiteFooter />
    </main>
  )
}

export function HowItWorksPage() {
  return (
    <FooterPage title={howCopy.title}>
      <HowItWorks />
    </FooterPage>
  )
}

function FeedbackPage({ start }: { start: FeedbackStart }) {
  const session = useSession()
  const navigate = useNavigate()
  // Back where the owner came from; a page opened on its own goes to Portfolio.
  const leave = () => (window.history.length > 1 ? window.history.back() : void navigate({ to: '/' }))
  return (
    <FooterPage title={start === 'help' ? feedbackCopy.help : feedbackCopy.feedback}>
      <FeedbackFlow key={start} start={start} accountKey={session.data?.accountKey} onLeave={leave} />
    </FooterPage>
  )
}

export const HelpPage = () => <FeedbackPage start="help" />
export const SendFeedbackPage = () => <FeedbackPage start="feedback" />
