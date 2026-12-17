export default function Wordmark({ className = '' }: { className?: string }) {
  return (
    <img
      src="/tapped-in-logo.svg"
      alt="Tapped In!"
      width={708}
      height={390}
      className={`block w-auto max-w-full object-contain shrink-0 ${className}`}
    />
  )
}
