import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { Lock, Eye, EyeOff, Loader2, ShieldAlert } from 'lucide-react';

interface AccessAuthContextValue {
  authRequired: boolean;
  authenticated: boolean;
  logout: () => Promise<void>;
}

const AccessAuthContext = createContext<AccessAuthContextValue>({
  authRequired: false,
  authenticated: true,
  logout: async () => {},
});

export const useAccessAuth = () => useContext(AccessAuthContext);

export const AccessGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [checking, setChecking] = useState(true);
  const [authRequired, setAuthRequired] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const checkStatus = useCallback(async () => {
    setChecking(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/auth/status', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      setAuthRequired(Boolean(data.authRequired));
      setAuthenticated(Boolean(data.authenticated));
    } catch (e: any) {
      setErrorMsg('無法確認系統驗證狀態，請重新整理頁面再試。');
      setAuthRequired(true);
      setAuthenticated(false);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    checkStatus();
  }, [checkStatus]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim()) {
      setErrorMsg('請輸入存取密碼');
      return;
    }
    setSubmitting(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setErrorMsg(data.error || '密碼不正確，請重新輸入');
        return;
      }
      setPassword('');
      setAuthenticated(true);
    } catch {
      setErrorMsg('登入連線失敗，請檢查網路後重試');
    } finally {
      setSubmitting(false);
    }
  };

  const logout = useCallback(async () => {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
      });
    } finally {
      if (authRequired) {
        setAuthenticated(false);
      }
    }
  }, [authRequired]);

  if (checking) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen bg-slate-50 gap-3 font-sans">
        <Loader2 className="w-7 h-7 text-indigo-600 animate-spin" />
        <p className="text-sm font-medium text-slate-500">正在確認存取權限...</p>
      </div>
    );
  }

  if (authRequired && !authenticated) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-slate-50 p-6 font-sans">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-sm p-8">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-11 h-11 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-600 flex items-center justify-center shrink-0">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold font-display text-slate-900">EcoScan</h1>
              <p className="text-xs text-slate-500">請輸入系統存取密碼以繼續管理名片資料</p>
            </div>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="ecoscan-access-password" className="block text-sm font-semibold text-slate-800 mb-1.5">
                存取密碼
              </label>
              <div className="relative">
                <input
                  id="ecoscan-access-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={submitting}
                  placeholder="輸入存取密碼"
                  className="w-full h-11 pl-3.5 pr-11 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-colors"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-500 hover:text-slate-800 rounded-lg transition-colors cursor-pointer"
                  aria-label={showPassword ? '隱藏密碼' : '顯示密碼'}
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {errorMsg && (
              <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700">
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full h-11 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              {submitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>驗證中...</span>
                </>
              ) : (
                <span>進入系統</span>
              )}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <AccessAuthContext.Provider value={{ authRequired, authenticated, logout }}>
      {children}
    </AccessAuthContext.Provider>
  );
};
