// Owner-facing launch errors can leave the rest of the Host up.
export class RouterUnavailable extends Error {
  override name = 'RouterUnavailable';
}
