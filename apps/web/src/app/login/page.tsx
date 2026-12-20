'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState, type FormEvent } from 'react';
import { loginRequestSchema, registerRequestSchema } from '@atlas/contracts';
import {
  AppShell,
  Button,
  FormField,
  PageHeader,
  SectionCard,
  StateNotice,
  TabBar,
  inputClassName,
  uiStyles,
} from '../../components';
import { createWorkspaceClient, getApiErrorInfo } from '../../lib/workspace-client';

type AuthTab = 'login' | 'register';

export default function LoginPage() {
  const router = useRouter();
  const client = useMemo(() => createWorkspaceClient(), []);

  const [activeTab, setActiveTab] = useState<AuthTab>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  function switchTab(nextTab: AuthTab) {
    if (isSubmitting) return;
    setActiveTab(nextTab);
    setErrorMessage(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    if (activeTab === 'login') {
      const validation = loginRequestSchema.safeParse({ email, password });
      if (!validation.success) {
        const firstIssue = validation.error.issues[0];
        setErrorMessage(firstIssue?.message ?? 'Please enter a valid email and password.');
        return;
      }

      setIsSubmitting(true);
      try {
        await client.login(validation.data);
        router.push('/workspaces');
      } catch (error) {
        setErrorMessage(
          getApiErrorInfo(error, 'Sign in failed. Please check your credentials.').message,
        );
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    const validation = registerRequestSchema.safeParse({
      email,
      password,
      displayName,
    });
    if (!validation.success) {
      const firstIssue = validation.error.issues[0];
      setErrorMessage(
        firstIssue?.message ?? 'Please enter a valid display name, email, and password.',
      );
      return;
    }

    setIsSubmitting(true);
    try {
      await client.register(validation.data);
      router.push('/workspaces');
    } catch (error) {
      setErrorMessage(
        getApiErrorInfo(error, 'Account registration failed. Please try again.').message,
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <AppShell activeTopNav="login">
      <PageHeader
        title="ATLAS Authentication"
        description="Sign in or create an account to access your workspaces."
      />

      <SectionCard className={uiStyles.centeredCard} ariaLabel="Authentication">
        <TabBar
          ariaLabel="Authentication mode"
          tabs={[
            { id: 'login', buttonId: 'tab-login', label: 'Sign In', controlsId: 'panel-auth' },
            {
              id: 'register',
              buttonId: 'tab-register',
              label: 'Register',
              controlsId: 'panel-auth',
            },
          ]}
          activeTabId={activeTab}
          onSelect={(id) => switchTab(id as AuthTab)}
          disabled={isSubmitting}
        />

        <div
          id="panel-auth"
          role="tabpanel"
          aria-labelledby={activeTab === 'login' ? 'tab-login' : 'tab-register'}
          className={uiStyles.stack}
        >
          {errorMessage && <StateNotice variant="error">{errorMessage}</StateNotice>}

          <form className={uiStyles.stack} onSubmit={handleSubmit} noValidate>
            {activeTab === 'register' && (
              <FormField id="auth-display-name" label="Display Name" required>
                <input
                  id="auth-display-name"
                  name="displayName"
                  type="text"
                  className={inputClassName()}
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  autoComplete="name"
                  placeholder="Ada Lovelace"
                  maxLength={80}
                  disabled={isSubmitting}
                  required
                />
              </FormField>
            )}

            <FormField id="auth-email" label="Email" required>
              <input
                id="auth-email"
                name="email"
                type="email"
                className={inputClassName()}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="email"
                placeholder="developer@example.com"
                maxLength={254}
                disabled={isSubmitting}
                required
              />
            </FormField>

            <FormField id="auth-password" label="Password" required>
              <input
                id="auth-password"
                name="password"
                type="password"
                className={inputClassName()}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete={activeTab === 'login' ? 'current-password' : 'new-password'}
                placeholder={
                  activeTab === 'register' ? 'Minimum 8 characters' : 'Enter your password'
                }
                maxLength={128}
                disabled={isSubmitting}
                required
              />
            </FormField>

            <Button variant="primary" type="submit" disabled={isSubmitting}>
              {isSubmitting
                ? activeTab === 'login'
                  ? 'Signing in...'
                  : 'Creating account...'
                : activeTab === 'login'
                  ? 'Sign In'
                  : 'Create Account'}
            </Button>
          </form>
        </div>
      </SectionCard>
    </AppShell>
  );
}
