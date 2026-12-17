export {}

declare global {
  interface BeforeInstallPromptEvent extends Event {
    readonly platforms: string[]
    readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
    prompt(): Promise<void>
  }

  interface WindowEventMap {
    beforeinstallprompt: BeforeInstallPromptEvent
  }

  /** Chrome's Launch Handler API: how an open app window is handed a launch — a link clicked
   *  elsewhere, with the manifest's launch_handler set to focus-existing. */
  interface LaunchParams {
    readonly targetURL?: string
  }

  interface LaunchQueue {
    setConsumer(consumer: (params: LaunchParams) => void): void
  }

  interface Window {
    launchQueue?: LaunchQueue
  }

  /** Non-standard, iOS only: true when the page was launched from a Home Screen icon. */
  interface Navigator {
    standalone?: boolean
  }
}
