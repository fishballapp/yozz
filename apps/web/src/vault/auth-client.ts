import { passkeyClient } from '@better-auth/passkey/client';
import { ACCOUNT_HEADER } from '@yozz.app/vault-contract/constants';
import { magicLinkClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';
import { getApiBaseUrl } from './api-base-url';

const make = (userId?: string) =>
  createAuthClient({
    baseURL: getApiBaseUrl(),
    fetchOptions: {
      credentials: 'include',
      ...(userId !== undefined && { headers: { [ACCOUNT_HEADER]: userId } }),
    },
    plugins: userId === undefined ? [passkeyClient(), magicLinkClient()] : [passkeyClient()],
  });
const authClient = make();
const cb = (path: string) => `${window.location.origin}${path}`;
type UserPk = { userId: string; passkeyId: string };
type Ext = AuthenticationExtensionsClientInputs;

export const requestSignupLink = (email: string) =>
  authClient.signIn.magicLink({ email, name: email, callbackURL: cb('/enrol') });
export const requestRecoveryLink = (email: string) =>
  authClient.signIn.magicLink({ email, callbackURL: cb('/enrol?reset=true') });
export const signInWithPassword = (email: string, password: string) =>
  authClient.signIn.email({ email, password });
export const signInWithPasskey = (extensions?: Ext) =>
  authClient.signIn.passkey({ extensions, returnWebAuthnResponse: true });
export const addPasskeyAuthenticator = (o: { userId: string; extensions?: Ext }) =>
  make(o.userId).passkey.addPasskey({ extensions: o.extensions, returnWebAuthnResponse: true });
export const renamePasskeyAuthenticator = (o: UserPk & { name: string }) =>
  make(o.userId).passkey.updatePasskey({ id: o.passkeyId, name: o.name });
export const listPasskeyAuthenticators = (userId: string) =>
  make(userId).passkey.listUserPasskeys();
export const deletePasskeyAuthenticator = (o: UserPk) =>
  make(o.userId).passkey.deletePasskey({ id: o.passkeyId });
export const signOut = (userId: string) => make(userId).signOut();
export const getSession = () => authClient.getSession();
