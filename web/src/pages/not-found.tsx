import { ButtonLink } from '../ui/button.tsx'
import { Page } from '../ui/page.tsx'

export function NotFoundPage() {
  return (
    <Page title="This page does not exist" lead="The address is wrong, or what it showed was deleted.">
      <ButtonLink to="/" look="primary">
        Go to the overview
      </ButtonLink>
    </Page>
  )
}
