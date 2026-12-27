/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  experimental: {
    // Import z Excela wysyła do 5000 wierszy, a domyślny limit to 1 MB.
    // Taki sam limit ma nginx (client_max_body_size).
    serverActions: { bodySizeLimit: '4mb' },
  },
  // Opcjonalnie: wyłączamy sprawdzanie typów i linta podczas buildu na RPi, aby zaoszczędzić RAM
  typescript: {
    ignoreBuildErrors: true,
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
};

export default nextConfig;
