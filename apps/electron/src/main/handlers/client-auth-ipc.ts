// input: The desktop client-auth service and Electron ipcMain
// output: Account IPC for sign-in, sign-up, email verification, Feishu, and sign-out
// pos: Main-process auth boundary; state broadcast stays with the shell that owns the windows

import { app, BrowserWindow, ipcMain } from 'electron'
import { CLIENT_AUTH_IPC_CHANNELS } from '../../shared/types'
import type { ClientAuthService } from '../client-auth'
import { readWalletRequest } from '../../shared/wallet'

export function registerClientAuthIpc(authService: ClientAuthService): void {
  ipcMain.handle(CLIENT_AUTH_IPC_CHANNELS.GET_STATE, () => authService.getState())
  ipcMain.handle(CLIENT_AUTH_IPC_CHANNELS.SIGN_IN, async (_event, input: unknown) => {
    const record = input && typeof input === 'object'
      ? input as Record<string, unknown>
      : {}
    return authService.signIn({
      identifier: typeof record.identifier === 'string' ? record.identifier : '',
      password: typeof record.password === 'string' ? record.password : '',
    })
  })
  ipcMain.handle(CLIENT_AUTH_IPC_CHANNELS.SIGN_UP, async (_event, input: unknown) => {
    const record = input && typeof input === 'object'
      ? input as Record<string, unknown>
      : {}
    return authService.signUp({
      identifier: typeof record.identifier === 'string' ? record.identifier : '',
      password: typeof record.password === 'string' ? record.password : '',
      name: typeof record.name === 'string' ? record.name : undefined,
    })
  })
  ipcMain.handle(CLIENT_AUTH_IPC_CHANNELS.VERIFY_EMAIL, async (_event, input: unknown) => {
    const record = input && typeof input === 'object'
      ? input as Record<string, unknown>
      : {}
    await authService.verifyEmailOtp({
      email: typeof record.email === 'string' ? record.email : '',
      otp: typeof record.otp === 'string' ? record.otp : '',
    })
  })
  ipcMain.handle(CLIENT_AUTH_IPC_CHANNELS.RESEND_VERIFICATION_EMAIL, async (_event, input: unknown) => {
    const record = input && typeof input === 'object'
      ? input as Record<string, unknown>
      : {}
    await authService.sendEmailVerificationOtp({
      email: typeof record.email === 'string' ? record.email : '',
    })
  })
  ipcMain.handle(CLIENT_AUTH_IPC_CHANNELS.SIGN_IN_WITH_FEISHU, async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    const user = await authService.signInWithFeishu()
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore()
      window.show()
      if (process.platform === 'darwin') app.focus({ steal: true })
    }
    return user
  })
  ipcMain.handle(CLIENT_AUTH_IPC_CHANNELS.CANCEL_FEISHU_SIGN_IN, () => {
    authService.cancelFeishuSignIn()
  })
  ipcMain.handle(CLIENT_AUTH_IPC_CHANNELS.SIGN_OUT, () => authService.signOut())
  ipcMain.handle(CLIENT_AUTH_IPC_CHANNELS.WALLET, (_event, input: unknown, accountKey: unknown) => {
    const request = readWalletRequest(input)
    if (!request || typeof accountKey !== 'string' || accountKey.length > 1024) {
      return { ok: false, code: 'invalid_wallet_request', status: 400 }
    }
    return authService.requestWallet(request, accountKey)
  })
}
