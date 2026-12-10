import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { FormAlert, FormField } from "@/components/common/FormField";
import { Button } from "@/components/ui/button";
import { emailError, MIN_PASSWORD_LENGTH, passwordError, problemText } from "@/lib/authForm";
import { AuthLayout } from "@/layouts/AuthLayout";
import { ownerRecovery } from "@/services/auth";

/** For a locked-out Owner only. It works only while the person running the server has set OWNER_RECOVERY_TOKEN; the page itself never says whether that is so. */
export default function OwnerRecoveryPage() {
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [errors, setErrors] = useState<{ email?: string; token?: string; password?: string; confirm?: string }>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const next = {
      email: emailError(email),
      token: token.trim() ? undefined : "Enter the recovery code you set on the server",
      password: passwordError(password),
      confirm: confirm === password ? undefined : "The two passwords do not match",
    };
    setErrors(next);
    setProblem(null);
    if (next.email || next.token || next.password || next.confirm) return;
    setBusy(true);
    try {
      await ownerRecovery(email.trim(), token.trim(), password);
      navigate("/login", { replace: true, state: { passwordReset: true } });
    } catch (err) {
      setProblem(problemText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthLayout
      title="Owner password recovery"
      description="For the Owner who cannot sign in. You need the recovery code that you set on the server yourself. You will be signed out everywhere."
      footer={
        <Link to="/login" className="font-medium text-primary-ink underline-offset-4 hover:underline">
          Back to sign in
        </Link>
      }
    >
      <form onSubmit={submit} noValidate className="space-y-4">
        {problem && <FormAlert>{problem}</FormAlert>}
        <FormField label="Owner email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} error={errors.email} />
        <FormField label="Recovery code" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} error={errors.token} hint="The value of OWNER_RECOVERY_TOKEN on the server." />
        <FormField label="New password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} error={errors.password} hint={`At least ${MIN_PASSWORD_LENGTH} characters.`} />
        <FormField label="Repeat the new password" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} error={errors.confirm} />
        <Button type="submit" className="w-full" disabled={busy}>
          {busy ? "Saving…" : "Set new Owner password"}
        </Button>
      </form>
    </AuthLayout>
  );
}
