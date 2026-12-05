import { describe, it, expect } from 'vitest';
import { resolveHost, pageOrigin } from '../src/pageGuard.js';

describe('resolveHost', () => {
  it('defaults to loopback when HOST is unset', () => {
    expect(resolveHost(undefined)).toBe('127.0.0.1');
  });

  it('uses an explicit address', () => {
    expect(resolveHost('100.64.0.1')).toBe('100.64.0.1'); // PII-OK: the first address of the range, not a real host
  });

  it('refuses an empty HOST rather than binding every interface', () => {
    expect(() => resolveHost('')).toThrow(/HOST is set but empty/);
  });
});

describe('pageOrigin', () => {
  it('is the origin of FLIGHTTRUTH_URL when it is set', () => {
    expect(pageOrigin({ FLIGHTTRUTH_URL: 'http://Flights.example:8080/trips/', HOST: '127.0.0.1', PORT: '3000' })).toBe('http://flights.example:8080');
  });

  it('drops a default port, as a browser does in Origin', () => {
    expect(pageOrigin({ FLIGHTTRUTH_URL: 'https://flights.example:443' })).toBe('https://flights.example');
  });

  it('is http://HOST:PORT when FLIGHTTRUTH_URL is unset', () => {
    expect(pageOrigin({ HOST: '127.0.0.1', PORT: '4000' })).toBe('http://127.0.0.1:4000');
  });

  it('defaults to loopback on port 3000', () => {
    expect(pageOrigin({})).toBe('http://127.0.0.1:3000');
  });

  it('brackets an IPv6 HOST', () => {
    expect(pageOrigin({ HOST: '::1', PORT: '3000' })).toBe('http://[::1]:3000');
  });

  it('refuses an empty HOST', () => {
    expect(() => pageOrigin({ HOST: '' })).toThrow(/HOST is set but empty/);
  });

  it('refuses a FLIGHTTRUTH_URL that is not a URL', () => {
    expect(() => pageOrigin({ FLIGHTTRUTH_URL: 'my server' })).toThrow();
  });
});
