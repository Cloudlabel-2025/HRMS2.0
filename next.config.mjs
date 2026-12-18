/** @type {import('next').NextConfig} */
const nextConfig = process.env.HRMS_DESKTOP_BUILD === '1' ? { output: 'standalone' } : {};

export default nextConfig;
