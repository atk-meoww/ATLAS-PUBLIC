import type { KaliOfficialGuidanceResponse } from '@atlas/shared-types';

/**
 * Official Kali Linux download and cryptographic verification guidance.
 * Never hardcodes ISO checksums or unofficial mirror URLs.
 */
export function getKaliOfficialGuidance(): KaliOfficialGuidanceResponse {
  return {
    officialLinks: [
      {
        label: 'Official Kali Linux Downloads',
        url: 'https://www.kali.org/get-kali/',
        purpose:
          'Obtain official Kali Linux installer ISOs, live images, and pre-built VirtualBox images.',
      },
      {
        label: 'Official Kali Image Verification Documentation',
        url: 'https://www.kali.org/docs/introduction/download-images-securely/',
        purpose:
          'Follow official step-by-step instructions to verify SHA256SUMS and GPG signatures before importing or booting any image.',
      },
      {
        label: 'Official Kali Archive Signing Key (PGP)',
        url: 'https://archive.kali.org/archive-key.asc',
        purpose:
          'Download the official Kali Linux Archive PGP public key used to verify SHA256SUMS.gpg.',
      },
    ],
    checksumVerificationSteps: [
      'Download your chosen Kali Linux image together with the matching SHA256SUMS manifest from https://www.kali.org/get-kali/.',
      'First verify the GPG signature on SHA256SUMS (see GPG verification steps) so you know the checksum list has not been tampered with.',
      'Locate the 64-character SHA-256 digest corresponding to your exact downloaded filename inside SHA256SUMS.',
      'Verify the local file digest using the ATLAS Local Agent read-only SHA-256 verifier (inside an approved directory) or an OS utility (PowerShell Get-FileHash / certutil on Windows, sha256sum on Linux/macOS) and confirm an exact match.',
    ],
    gpgSignatureVerificationSteps: [
      'Download both SHA256SUMS and SHA256SUMS.gpg alongside the official Kali archive key from https://archive.kali.org/archive-key.asc.',
      'Import the official key into GPG (`gpg --import archive-key.asc`) and compare its primary key fingerprint against the fingerprint published at https://www.kali.org/docs/introduction/download-images-securely/.',
      'Run `gpg --verify SHA256SUMS.gpg SHA256SUMS` and confirm GPG reports a Good signature from the official Kali Linux Archive key before trusting any checksum in SHA256SUMS.',
    ],
    securityNotice:
      'ATLAS never hardcodes Kali ISO checksums, never links to third-party or unofficial mirrors, never downloads OS images automatically, and never installs hypervisors or modifies the host OS. Always verify both SHA256SUMS.gpg and the file SHA-256 digest prior to creating or booting a VM.',
  };
}
