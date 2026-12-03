/**
 * The rejection of a call whose session has ended: the browser is on its way
 * to sign-in. It imports nothing, so the root entry's `Toast` can match it
 * by class without bringing in the API client.
 */
export class SignInRedirect extends Error {
  override readonly name = "SignInRedirect";
}
