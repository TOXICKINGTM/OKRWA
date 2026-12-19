import React, { useState, useEffect } from 'react';
import {
  X,
  LogIn,
  LogOut,
  RefreshCw,
  CheckCircle,
  AlertCircle,
  Smartphone,
  KeyRound,
  User,
  Lock,
  Eye,
  EyeOff
} from 'lucide-react';
import type { Batch, UserSession } from '../types.ts';

interface LoginModalProps {
  isOpen: boolean;
  onClose: () => void;
  required?: boolean;
  session: UserSession | null;
  enrolledCount: number;
  localEnrolledIds: string[];
  localBatches?: Batch[];
  onLoginSuccess: (payload: {
    session: UserSession;
    enrolledIds: string[];
    unlockedIds?: string[];
    syncedBatches: Batch[];
    catalogBatches?: Batch[];
  }) => void;
  onSyncNow: () => Promise<void>;
  onLogout: () => Promise<void>;
}

export const LoginModal: React.FC<LoginModalProps> = ({
  isOpen,
  onClose,
  required = false,
  session,
  enrolledCount,
  localEnrolledIds,
  onLoginSuccess,
  onSyncNow,
  onLogout
}) => {
  const [loginMode, setLoginMode] = useState<'otp' | 'password'>('otp');
  const [mobile, setMobile] = useState('');
  const [otp, setOtp] = useState('');
  const [otpRequestId, setOtpRequestId] = useState('');
  const [resetToken, setResetToken] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [loginId, setLoginId] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [sendingOtp, setSendingOtp] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [loggingInPassword, setLoggingInPassword] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [status, setStatus] = useState<{ type: 'info' | 'success' | 'error'; msg: string } | null>(null);

  useEffect(() => {
    if (isOpen) {
      setStatus(null);
      setResetToken(null);
      setNewPassword('');
      if (session?.mobile) {
        setMobile(session.mobile);
      }
    }
  }, [isOpen, session?.mobile]);

  if (!isOpen) return null;

  const handleModeSwitch = (mode: 'otp' | 'password') => {
    setLoginMode(mode);
    setResetToken(null);
    setNewPassword('');
    setStatus(null);
  };

  const handleSendOtp = async () => {
    const raw = mobile.trim();
    const cleaned = raw.replace(/\D+/g, '');
    const isEmail = raw.includes('@');
    const identifier = isEmail ? raw : cleaned.slice(-10);

    if (!identifier || (!isEmail && identifier.length < 10)) {
      setStatus({ type: 'error', msg: 'Please enter a valid 10-digit mobile number or email.' });
      return;
    }

    setSendingOtp(true);
    setResetToken(null);
    setStatus({ type: 'info', msg: 'Sending OTP via Rojgar With Ankit...' });
    try {
      const res = await fetch(`/api/auth/send_otp?mobile=${encodeURIComponent(identifier)}`);
      const data = (await res.json().catch(() => ({}))) as {
        state?: number;
        success?: boolean;
        otpRequestId?: string;
        msg?: string;
        error?: string;
      };

      if (res.ok && (data.state === 200 || data.success !== false)) {
        if (data.otpRequestId) setOtpRequestId(data.otpRequestId);
        setStatus({ type: 'success', msg: data.msg || 'OTP sent successfully. Check your messages.' });
      } else {
        setStatus({ type: 'error', msg: data.msg || data.error || 'Could not send OTP.' });
      }
    } catch {
      setStatus({ type: 'error', msg: 'Network error while sending OTP.' });
    } finally {
      setSendingOtp(false);
    }
  };

  const handleCompletePasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetToken || !newPassword.trim()) {
      setStatus({ type: 'error', msg: 'Please enter a new password to complete login.' });
      return;
    }

    setVerifying(true);
    setStatus({ type: 'info', msg: 'Updating password and syncing your RWA batches...' });
    try {
      const res = await fetch('/api/auth/complete_password_reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resetToken,
          newPassword: newPassword.trim(),
          identifier: mobile.trim(),
          localEnrolledIds
        })
      });
      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        msg?: string;
        session?: UserSession;
        enrolledIds?: string[];
        unlockedIds?: string[];
        syncedBatches?: Batch[];
        catalogBatches?: Batch[];
      };

      if (res.ok && data.success && data.session) {
        onLoginSuccess({
          session: data.session,
          enrolledIds: Array.isArray(data.enrolledIds) ? data.enrolledIds : [],
          unlockedIds: Array.isArray(data.unlockedIds) ? data.unlockedIds : [],
          syncedBatches: Array.isArray(data.syncedBatches) ? data.syncedBatches : [],
          catalogBatches: Array.isArray(data.catalogBatches) ? data.catalogBatches : undefined
        });
        setOtp('');
        setOtpRequestId('');
        setResetToken(null);
        setNewPassword('');
        setStatus({ type: 'success', msg: 'Logged in & RWA batches synced!' });
        if (!required) setTimeout(() => onClose(), 450);
      } else {
        setStatus({ type: 'error', msg: data.msg || 'Could not complete password update.' });
      }
    } catch {
      setStatus({ type: 'error', msg: 'Network error while updating password.' });
    } finally {
      setVerifying(false);
    }
  };

  const handleVerifyLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = mobile.trim();
    const cleaned = raw.replace(/\D+/g, '');
    const isEmail = raw.includes('@');
    const identifier = isEmail ? raw : cleaned.slice(-10);
    const cleanedOtp = otp.trim();

    if (!identifier || (!isEmail && identifier.length < 10) || !cleanedOtp) {
      setStatus({ type: 'error', msg: 'Both mobile number / email and OTP are required.' });
      return;
    }

    setVerifying(true);
    setStatus({ type: 'info', msg: 'Verifying login and syncing your Rojgar With Ankit batches...' });
    try {
      const res = await fetch('/api/auth/verify_login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mobile: identifier,
          identifier,
          otp: cleanedOtp,
          otpRequestId: otpRequestId || undefined,
          localEnrolledIds
        })
      });
      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        needsPasswordReset?: boolean;
        resetToken?: string;
        msg?: string;
        session?: UserSession;
        enrolledIds?: string[];
        unlockedIds?: string[];
        syncedBatches?: Batch[];
        catalogBatches?: Batch[];
      };

      if (res.ok && data.needsPasswordReset && data.resetToken) {
        setResetToken(data.resetToken);
        setStatus({
          type: 'info',
          msg: data.msg || 'OTP verified. Enter a new password to complete your RWA login.'
        });
        return;
      }

      if (res.ok && data.success && data.session) {
        onLoginSuccess({
          session: data.session,
          enrolledIds: Array.isArray(data.enrolledIds) ? data.enrolledIds : [],
          unlockedIds: Array.isArray(data.unlockedIds) ? data.unlockedIds : [],
          syncedBatches: Array.isArray(data.syncedBatches) ? data.syncedBatches : [],
          catalogBatches: Array.isArray(data.catalogBatches) ? data.catalogBatches : undefined
        });
        setOtp('');
        setOtpRequestId('');
        setStatus({ type: 'success', msg: 'Logged in & RWA batches synced!' });
        if (!required) setTimeout(() => onClose(), 450);
      } else {
        setStatus({ type: 'error', msg: data.msg || 'Invalid OTP or login failed.' });
      }
    } catch {
      setStatus({ type: 'error', msg: 'Network error during login verification.' });
    } finally {
      setVerifying(false);
    }
  };

  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedId = loginId.trim();
    const cleanedPassword = password.trim();

    if (!cleanedId || !cleanedPassword) {
      setStatus({ type: 'error', msg: 'Mobile number / Email and Password are required.' });
      return;
    }

    const looksLikePhone = /^\+?[\d\s-]{10,}$/.test(cleanedId);
    const extractedDigits = looksLikePhone ? cleanedId.replace(/\D+/g, '').slice(-10) : '';
    const effectiveEmail = !looksLikePhone && cleanedId.includes('@') ? cleanedId.toLowerCase() : '';
    const effectiveUserId = looksLikePhone ? extractedDigits : effectiveEmail || cleanedId;
    const effectiveMobile = looksLikePhone ? extractedDigits : '';

    setLoggingInPassword(true);
    setStatus({ type: 'info', msg: 'Signing in with Rojgar With Ankit and syncing your batches...' });
    try {
      const loginRes = await fetch('/api/auth/password_login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          loginId: cleanedId,
          userId: effectiveUserId,
          mobile: effectiveMobile,
          email: effectiveEmail,
          password: cleanedPassword,
          localEnrolledIds
        })
      });

      const loginData = (await loginRes.json().catch(() => ({}))) as {
        success?: boolean;
        next?: string;
        otpRequestId?: string;
        msg?: string;
        error?: string;
        session?: UserSession;
        enrolledIds?: string[];
        unlockedIds?: string[];
        syncedBatches?: Batch[];
        catalogBatches?: Batch[];
      };

      if (loginData.next === 'password_expired') {
        setMobile(effectiveMobile || cleanedId);
        if (loginData.otpRequestId) setOtpRequestId(loginData.otpRequestId);
        setLoginMode('otp');
        setStatus({
          type: 'info',
          msg: loginData.msg || 'Password expired. Verify the OTP sent to your mobile.'
        });
        return;
      }

      if (!loginRes.ok || !loginData.success || !loginData.session) {
        setStatus({ type: 'error', msg: loginData.msg || loginData.error || 'Could not sign in right now.' });
        return;
      }

      // Trigger immediate batch fetch for this account to guarantee the latest catalog & user batches
      let fetchedCatalog: Batch[] | undefined = Array.isArray(loginData.catalogBatches)
        ? loginData.catalogBatches
        : undefined;
      let fetchedUserBatches: Batch[] = [];
      let fetchedEnrolledIds: string[] = [];
      let fetchedUnlockedIds: string[] = [];

      const batchesRes = await fetch('/api/batches?refresh=1', {
        cache: 'no-store',
        headers: loginData.session.sessionId
          ? { 'X-Session-Id': loginData.session.sessionId }
          : {}
      }).catch(() => null);

      if (batchesRes && batchesRes.ok) {
        const bData = (await batchesRes.json().catch(() => null)) as {
          new?: Batch[];
          old?: Batch[];
          userBatches?: Batch[];
          enrolledIds?: string[];
          unlockedIds?: string[];
        } | null;
        if (bData) {
          const freshList = [...(bData.new || []), ...(bData.old || [])];
          if (freshList.length > 0) fetchedCatalog = freshList;
          if (Array.isArray(bData.userBatches)) fetchedUserBatches = bData.userBatches;
          if (Array.isArray(bData.enrolledIds)) fetchedEnrolledIds = bData.enrolledIds;
          if (Array.isArray(bData.unlockedIds)) fetchedUnlockedIds = bData.unlockedIds;
        }
      }

      const mergedEnrolled = Array.from(
        new Set([
          ...localEnrolledIds,
          ...(Array.isArray(loginData.enrolledIds) ? loginData.enrolledIds : []),
          ...fetchedEnrolledIds
        ])
      );
      const mergedUnlocked = Array.from(
        new Set([
          ...(Array.isArray(loginData.unlockedIds) ? loginData.unlockedIds : []),
          ...fetchedUnlockedIds
        ])
      );
      const mergedSyncedMap = new Map<string, Batch>();
      for (const b of [
        ...(Array.isArray(loginData.syncedBatches) ? loginData.syncedBatches : []),
        ...fetchedUserBatches
      ]) {
        if (b?.id) mergedSyncedMap.set(String(b.id), b);
      }

      onLoginSuccess({
        session: loginData.session,
        enrolledIds: mergedEnrolled,
        unlockedIds: mergedUnlocked,
        syncedBatches: Array.from(mergedSyncedMap.values()),
        catalogBatches: fetchedCatalog
      });

      setPassword('');
      setShowPassword(false);
      setStatus({ type: 'success', msg: 'Logged in & RWA batches synced!' });
      if (!required) setTimeout(() => onClose(), 450);
    } catch {
      setStatus({ type: 'error', msg: 'Network error while signing in.' });
    } finally {
      setLoggingInPassword(false);
    }
  };

  const handleManualSync = async () => {
    setSyncing(true);
    setStatus(null);
    try {
      await onSyncNow();
      setStatus({ type: 'success', msg: 'Rojgar With Ankit batches & enrolled list synced.' });
    } catch {
      setStatus({ type: 'error', msg: 'Could not sync batches right now.' });
    } finally {
      setSyncing(false);
    }
  };

  const handleLogoutClick = async () => {
    setLoggingOut(true);
    try {
      await onLogout();
      setOtp('');
      setOtpRequestId('');
      setPassword('');
      setResetToken(null);
      setNewPassword('');
      setStatus({ type: 'info', msg: 'Logged out. Your catalog and saved batches remain intact.' });
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div
      className={`fixed inset-0 z-[60] flex items-center justify-center p-4 ${
        required ? 'bg-[#06070a]' : 'bg-black/80 backdrop-blur-md'
      }`}
    >
      {!required && <div className="absolute inset-0" onClick={onClose} />}
      <div className="relative w-full max-w-md bg-[#0d0f15] border border-white/10 rounded-3xl p-6 sm:p-7 shadow-2xl z-10 overflow-hidden">
        {!required && (
          <button
            onClick={onClose}
            className="absolute top-4 right-4 p-2 text-zinc-400 hover:text-white rounded-full bg-white/5 hover:bg-white/10 transition-colors"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        )}

        <div className="mb-5">
          <p className="text-[11px] font-bold tracking-[0.18em] uppercase text-blue-400 mb-1">
            ROJGAR WITH ANKIT ACCOUNT
          </p>
          <h2 className="text-xl font-bold text-white font-heading">
            {session ? 'Account & Batch Sync' : 'Sign In with Rojgar With Ankit'}
          </h2>
          <p className="text-xs text-zinc-400 mt-1">
            {session
              ? 'Your synced RWA batches and enrolled list persist across reloads and sessions.'
              : 'Sign in with your Rojgar With Ankit credentials to sync your purchased batches automatically.'}
          </p>
        </div>

        {status && (
          <div
            className={`mb-4 px-3.5 py-2.5 rounded-xl text-xs flex items-center gap-2 border ${
              status.type === 'error'
                ? 'bg-rose-500/10 text-rose-300 border-rose-500/25'
                : status.type === 'success'
                ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
                : 'bg-blue-500/10 text-blue-300 border-blue-500/25'
            }`}
          >
            {status.type === 'error' ? (
              <AlertCircle className="w-4 h-4 shrink-0" />
            ) : (
              <CheckCircle className="w-4 h-4 shrink-0" />
            )}
            <span>{status.msg}</span>
          </div>
        )}

        {session ? (
          <div className="space-y-4">
            <div className="bg-[#131620] border border-white/[0.07] rounded-2xl p-4 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">User</span>
                <span className="text-white font-semibold">
                  {session.firstName
                    ? session.mobile
                      ? `${session.firstName} (${session.mobile})`
                      : session.firstName
                    : session.mobile || session.userId}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">User ID</span>
                <span className="text-zinc-300 font-mono text-[11px]">{session.userId}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Saved / Enrolled Batches</span>
                <span className="text-emerald-400 font-semibold">{enrolledCount}</span>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2.5">
              <button
                type="button"
                onClick={handleManualSync}
                disabled={syncing}
                className="flex-1 py-3 px-4 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] text-xs font-bold flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
                <span>{syncing ? 'Syncing...' : 'Sync Batches'}</span>
              </button>

              <button
                type="button"
                onClick={handleLogoutClick}
                disabled={loggingOut}
                className="py-3 px-4 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-200 border border-white/10 text-xs font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>{loggingOut ? 'Logging out...' : 'Logout'}</span>
              </button>
            </div>
          </div>
        ) : resetToken ? (
          <form onSubmit={handleCompletePasswordReset} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                Set New Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  placeholder="Enter new password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full bg-[#131620] border border-white/[0.08] text-white text-sm rounded-xl pl-10 pr-10 py-2.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-white transition-colors"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
            <button
              type="submit"
              disabled={verifying}
              className="w-full py-3 px-4 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] font-bold text-sm flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
            >
              <LogIn className="w-4 h-4" />
              <span>{verifying ? 'Saving & Syncing...' : 'Save Password & Sync Batches'}</span>
            </button>
          </form>
        ) : (
          <div>
            <div
              role="tablist"
              aria-label="Login method"
              className="grid grid-cols-2 gap-1 p-1 mb-4 bg-[#131620] border border-white/[0.08] rounded-xl"
            >
              <button
                type="button"
                role="tab"
                aria-selected={loginMode === 'otp'}
                onClick={() => handleModeSwitch('otp')}
                className={`py-2 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
                  loginMode === 'otp'
                    ? 'bg-[#1d2232] text-white border border-white/10 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
                }`}
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>OTP Login</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={loginMode === 'password'}
                onClick={() => handleModeSwitch('password')}
                className={`py-2 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
                  loginMode === 'password'
                    ? 'bg-[#1d2232] text-white border border-white/10 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
                }`}
              >
                <Lock className="w-3.5 h-3.5" />
                <span>ID &amp; Password</span>
              </button>
            </div>

            {loginMode === 'otp' ? (
              <form onSubmit={handleVerifyLogin} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Mobile Number or Email
                  </label>
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <Smartphone className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        inputMode="tel"
                        placeholder="Enter 10-digit mobile or email"
                        value={mobile}
                        onChange={(e) => setMobile(e.target.value)}
                        className="w-full bg-[#131620] border border-white/[0.08] text-white text-sm rounded-xl pl-10 pr-3 py-2.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleSendOtp}
                      disabled={sendingOtp}
                      className="px-4 py-2.5 rounded-xl bg-[#1a1f2e] hover:bg-[#23293d] border border-white/10 text-white text-xs font-semibold whitespace-nowrap transition-colors disabled:opacity-60"
                    >
                      {sendingOtp ? 'Sending...' : 'Send OTP'}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    OTP Code
                  </label>
                  <div className="relative">
                    <KeyRound className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="Enter 4-digit OTP"
                      value={otp}
                      onChange={(e) => setOtp(e.target.value)}
                      className="w-full bg-[#131620] border border-white/[0.08] text-white text-sm rounded-xl pl-10 pr-3 py-2.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={verifying}
                  className="w-full py-3 px-4 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] font-bold text-sm flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                >
                  <LogIn className="w-4 h-4" />
                  <span>{verifying ? 'Verifying & Syncing...' : 'Login & Sync Batches'}</span>
                </button>
              </form>
            ) : (
              <form onSubmit={handlePasswordLogin} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Mobile Number / Email
                  </label>
                  <div className="relative">
                    <User className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      autoComplete="username"
                      placeholder="Enter mobile number or email"
                      value={loginId}
                      onChange={(e) => setLoginId(e.target.value)}
                      className="w-full bg-[#131620] border border-white/[0.08] text-white text-sm rounded-xl pl-10 pr-3 py-2.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Password
                  </label>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      placeholder="Enter password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full bg-[#131620] border border-white/[0.08] text-white text-sm rounded-xl pl-10 pr-10 py-2.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-white transition-colors"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loggingInPassword}
                  className="w-full py-3 px-4 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] font-bold text-sm flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                >
                  <LogIn className="w-4 h-4" />
                  <span>{loggingInPassword ? 'Logging in...' : 'Login'}</span>
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
