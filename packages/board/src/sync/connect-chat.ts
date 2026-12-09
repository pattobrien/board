export const connectChat = () =>
  import('@vercel/connect/chat').catch((error: unknown) => {
    throw new Error("couldn't load @vercel/connect, which a Vercel Connect connector needs", { cause: error })
  })
