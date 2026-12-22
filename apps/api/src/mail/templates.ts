/**
 * Plain-text transactional emails in the 12 app languages.
 *
 * The account's language comes first and English follows. English itself is sent together with Korean: accounts made
 * before signup looked at the client's language are all stored as "en", and many of them are Korean.
 * Nothing here is HTML, and the only value a user controls (the address) is the recipient, never part of the text.
 */
import type { LocaleCode } from "@autoflow/core";
import type { MailMessage } from "./mailer.js";

interface MailText {
  verify: { subject: string; intro: string; ignore: string };
  reset: { subject: string; intro: (minutes: number) => string; ignore: string };
  changed: { subject: string; body: string; notYou: string };
  deleted: { subject: string; body: string };
}

export const MAIL_TEXTS: Record<LocaleCode, MailText> = {
  en: {
    verify: { subject: "Verify your AutoFlow email", intro: "Open this link to confirm your email address for AutoFlow:", ignore: "If you did not create an account, ignore this email." },
    reset: { subject: "Reset your AutoFlow password", intro: (m) => `Open this link to reset your password (valid for ${m} minutes):`, ignore: "If you did not request this, ignore this email. Your password stays the same." },
    changed: { subject: "Your AutoFlow password was changed", body: "Your AutoFlow password was just changed and all other sessions were signed out.", notYou: "If this was not you, reset your password immediately." },
    deleted: { subject: "Your AutoFlow account was deleted", body: "Your AutoFlow account and all synced data were permanently deleted." },
  },
  ko: {
    verify: { subject: "AutoFlow 이메일 인증", intro: "아래 링크를 열어 AutoFlow 이메일 주소를 인증하세요:", ignore: "계정을 만들지 않았다면 이 메일을 무시하세요." },
    reset: { subject: "AutoFlow 비밀번호 재설정", intro: (m) => `아래 링크를 열어 비밀번호를 재설정하세요(${m}분 동안 유효):`, ignore: "요청하지 않았다면 이 메일을 무시하세요. 비밀번호는 바뀌지 않습니다." },
    changed: { subject: "AutoFlow 비밀번호 변경됨", body: "AutoFlow 비밀번호가 변경되어 다른 모든 세션이 로그아웃되었습니다.", notYou: "본인이 아니라면 즉시 비밀번호를 재설정하세요." },
    deleted: { subject: "AutoFlow 계정 삭제됨", body: "AutoFlow 계정과 동기화된 모든 데이터가 영구 삭제되었습니다." },
  },
  ja: {
    verify: { subject: "AutoFlow メールアドレスの確認", intro: "次のリンクを開いて、AutoFlow のメールアドレスを確認してください:", ignore: "アカウントを作成した覚えがない場合は、このメールを無視してください。" },
    reset: { subject: "AutoFlow パスワードの再設定", intro: (m) => `次のリンクを開いてパスワードを再設定してください（${m} 分間有効）:`, ignore: "お心当たりがない場合は、このメールを無視してください。パスワードは変更されません。" },
    changed: { subject: "AutoFlow のパスワードが変更されました", body: "AutoFlow のパスワードが変更され、ほかのすべてのセッションからログアウトしました。", notYou: "ご自身による変更でない場合は、すぐにパスワードを再設定してください。" },
    deleted: { subject: "AutoFlow アカウントが削除されました", body: "AutoFlow アカウントと同期済みのすべてのデータが完全に削除されました。" },
  },
  "zh-CN": {
    verify: { subject: "验证您的 AutoFlow 邮箱", intro: "请打开以下链接，确认您的 AutoFlow 邮箱地址：", ignore: "如果您没有创建账号，请忽略此邮件。" },
    reset: { subject: "重置您的 AutoFlow 密码", intro: (m) => `请打开以下链接重置密码（${m} 分钟内有效）：`, ignore: "如果这不是您本人的请求，请忽略此邮件，您的密码不会改变。" },
    changed: { subject: "您的 AutoFlow 密码已更改", body: "您的 AutoFlow 密码刚刚已更改，其他所有会话均已退出登录。", notYou: "如果这不是您本人的操作，请立即重置密码。" },
    deleted: { subject: "您的 AutoFlow 账号已删除", body: "您的 AutoFlow 账号及所有已同步的数据已被永久删除。" },
  },
  "zh-TW": {
    verify: { subject: "驗證您的 AutoFlow 電子郵件", intro: "請開啟以下連結，確認您的 AutoFlow 電子郵件地址：", ignore: "如果您沒有建立帳號，請忽略這封郵件。" },
    reset: { subject: "重設您的 AutoFlow 密碼", intro: (m) => `請開啟以下連結重設密碼（${m} 分鐘內有效）：`, ignore: "如果這不是您本人的要求，請忽略這封郵件，您的密碼不會變更。" },
    changed: { subject: "您的 AutoFlow 密碼已變更", body: "您的 AutoFlow 密碼剛剛已變更，其他所有工作階段均已登出。", notYou: "如果這不是您本人的操作，請立即重設密碼。" },
    deleted: { subject: "您的 AutoFlow 帳號已刪除", body: "您的 AutoFlow 帳號及所有已同步的資料已永久刪除。" },
  },
  es: {
    verify: { subject: "Verifica tu correo de AutoFlow", intro: "Abre este enlace para confirmar tu dirección de correo en AutoFlow:", ignore: "Si no has creado ninguna cuenta, ignora este correo." },
    reset: { subject: "Restablece tu contraseña de AutoFlow", intro: (m) => `Abre este enlace para restablecer tu contraseña (válido durante ${m} minutos):`, ignore: "Si no lo has solicitado, ignora este correo. Tu contraseña no cambiará." },
    changed: { subject: "Se ha cambiado tu contraseña de AutoFlow", body: "Tu contraseña de AutoFlow se acaba de cambiar y se han cerrado todas las demás sesiones.", notYou: "Si no has sido tú, restablece tu contraseña de inmediato." },
    deleted: { subject: "Se ha eliminado tu cuenta de AutoFlow", body: "Tu cuenta de AutoFlow y todos los datos sincronizados se han eliminado de forma permanente." },
  },
  fr: {
    verify: { subject: "Confirmez votre adresse e-mail AutoFlow", intro: "Ouvrez ce lien pour confirmer votre adresse e-mail pour AutoFlow :", ignore: "Si vous n’avez pas créé de compte, ignorez cet e-mail." },
    reset: { subject: "Réinitialisez votre mot de passe AutoFlow", intro: (m) => `Ouvrez ce lien pour réinitialiser votre mot de passe (valable ${m} minutes) :`, ignore: "Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail. Votre mot de passe reste inchangé." },
    changed: { subject: "Votre mot de passe AutoFlow a été modifié", body: "Votre mot de passe AutoFlow vient d’être modifié et toutes les autres sessions ont été déconnectées.", notYou: "Si ce n’était pas vous, réinitialisez immédiatement votre mot de passe." },
    deleted: { subject: "Votre compte AutoFlow a été supprimé", body: "Votre compte AutoFlow et toutes les données synchronisées ont été définitivement supprimés." },
  },
  de: {
    verify: { subject: "Bestätige deine E-Mail-Adresse für AutoFlow", intro: "Öffne diesen Link, um deine E-Mail-Adresse für AutoFlow zu bestätigen:", ignore: "Wenn du kein Konto erstellt hast, ignoriere diese E-Mail." },
    reset: { subject: "Setze dein AutoFlow-Passwort zurück", intro: (m) => `Öffne diesen Link, um dein Passwort zurückzusetzen (${m} Minuten gültig):`, ignore: "Wenn du das nicht angefordert hast, ignoriere diese E-Mail. Dein Passwort bleibt unverändert." },
    changed: { subject: "Dein AutoFlow-Passwort wurde geändert", body: "Dein AutoFlow-Passwort wurde gerade geändert und alle anderen Sitzungen wurden abgemeldet.", notYou: "Wenn du das nicht warst, setze dein Passwort sofort zurück." },
    deleted: { subject: "Dein AutoFlow-Konto wurde gelöscht", body: "Dein AutoFlow-Konto und alle synchronisierten Daten wurden endgültig gelöscht." },
  },
  "pt-BR": {
    verify: { subject: "Confirme seu e-mail do AutoFlow", intro: "Abra este link para confirmar seu endereço de e-mail no AutoFlow:", ignore: "Se você não criou uma conta, ignore este e-mail." },
    reset: { subject: "Redefina sua senha do AutoFlow", intro: (m) => `Abra este link para redefinir sua senha (válido por ${m} minutos):`, ignore: "Se você não fez esta solicitação, ignore este e-mail. Sua senha continua a mesma." },
    changed: { subject: "Sua senha do AutoFlow foi alterada", body: "Sua senha do AutoFlow acabou de ser alterada e todas as outras sessões foram encerradas.", notYou: "Se não foi você, redefina sua senha imediatamente." },
    deleted: { subject: "Sua conta do AutoFlow foi excluída", body: "Sua conta do AutoFlow e todos os dados sincronizados foram excluídos permanentemente." },
  },
  ru: {
    verify: { subject: "Подтвердите адрес электронной почты для AutoFlow", intro: "Откройте эту ссылку, чтобы подтвердить адрес электронной почты для AutoFlow:", ignore: "Если вы не создавали аккаунт, просто проигнорируйте это письмо." },
    reset: { subject: "Сброс пароля AutoFlow", intro: (m) => `Откройте эту ссылку, чтобы сбросить пароль (действует ${m} мин.):`, ignore: "Если вы этого не запрашивали, проигнорируйте это письмо. Ваш пароль не изменится." },
    changed: { subject: "Пароль AutoFlow изменён", body: "Ваш пароль AutoFlow только что был изменён, а все остальные сеансы завершены.", notYou: "Если это были не вы, немедленно сбросьте пароль." },
    deleted: { subject: "Аккаунт AutoFlow удалён", body: "Ваш аккаунт AutoFlow и все синхронизированные данные удалены безвозвратно." },
  },
  vi: {
    verify: { subject: "Xác minh email AutoFlow của bạn", intro: "Mở liên kết này để xác nhận địa chỉ email của bạn cho AutoFlow:", ignore: "Nếu bạn không tạo tài khoản, hãy bỏ qua email này." },
    reset: { subject: "Đặt lại mật khẩu AutoFlow", intro: (m) => `Mở liên kết này để đặt lại mật khẩu (có hiệu lực trong ${m} phút):`, ignore: "Nếu bạn không yêu cầu, hãy bỏ qua email này. Mật khẩu của bạn vẫn giữ nguyên." },
    changed: { subject: "Mật khẩu AutoFlow của bạn đã được thay đổi", body: "Mật khẩu AutoFlow của bạn vừa được thay đổi và tất cả các phiên khác đã bị đăng xuất.", notYou: "Nếu không phải bạn, hãy đặt lại mật khẩu ngay." },
    deleted: { subject: "Tài khoản AutoFlow của bạn đã bị xóa", body: "Tài khoản AutoFlow và toàn bộ dữ liệu đã đồng bộ của bạn đã bị xóa vĩnh viễn." },
  },
  id: {
    verify: { subject: "Verifikasi email AutoFlow Anda", intro: "Buka tautan ini untuk mengonfirmasi alamat email Anda untuk AutoFlow:", ignore: "Jika Anda tidak membuat akun, abaikan email ini." },
    reset: { subject: "Atur ulang kata sandi AutoFlow Anda", intro: (m) => `Buka tautan ini untuk mengatur ulang kata sandi Anda (berlaku selama ${m} menit):`, ignore: "Jika Anda tidak memintanya, abaikan email ini. Kata sandi Anda tidak berubah." },
    changed: { subject: "Kata sandi AutoFlow Anda telah diubah", body: "Kata sandi AutoFlow Anda baru saja diubah dan semua sesi lainnya telah dikeluarkan.", notYou: "Jika ini bukan Anda, segera atur ulang kata sandi Anda." },
    deleted: { subject: "Akun AutoFlow Anda telah dihapus", body: "Akun AutoFlow Anda dan semua data yang disinkronkan telah dihapus secara permanen." },
  },
};

/** The recipient's language, then the second one (see the file comment). */
function pair(locale: string): [MailText, MailText] {
  const own = Object.hasOwn(MAIL_TEXTS, locale) ? (locale as LocaleCode) : "en";
  return [MAIL_TEXTS[own], own === "en" ? MAIL_TEXTS.ko : MAIL_TEXTS.en];
}

const joined = (blocks: string[][]): string => blocks.map((b) => b.join("\n")).join("\n\n");

export function verifyEmailMessage(to: string, link: string, locale: string): MailMessage {
  const [a, b] = pair(locale);
  return {
    to,
    tag: "verify_email",
    subject: `${a.verify.subject} / ${b.verify.subject}`,
    text: joined([[a.verify.intro, b.verify.intro], [link], [a.verify.ignore, b.verify.ignore]]),
  };
}

export function passwordResetMessage(to: string, link: string, ttlMinutes: number, locale: string): MailMessage {
  const [a, b] = pair(locale);
  return {
    to,
    tag: "password_reset",
    subject: `${a.reset.subject} / ${b.reset.subject}`,
    text: joined([[a.reset.intro(ttlMinutes), b.reset.intro(ttlMinutes)], [link], [a.reset.ignore, b.reset.ignore]]),
  };
}

export function passwordChangedMessage(to: string, locale: string): MailMessage {
  const [a, b] = pair(locale);
  return {
    to,
    tag: "password_changed",
    subject: `${a.changed.subject} / ${b.changed.subject}`,
    text: joined([[a.changed.body, a.changed.notYou], [b.changed.body, b.changed.notYou]]),
  };
}

export function accountDeletedMessage(to: string, locale: string): MailMessage {
  const [a, b] = pair(locale);
  return { to, tag: "account_deleted", subject: `${a.deleted.subject} / ${b.deleted.subject}`, text: joined([[a.deleted.body], [b.deleted.body]]) };
}
