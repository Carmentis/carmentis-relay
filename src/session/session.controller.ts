import { BadRequestException, Body, Controller, Post } from '@nestjs/common';
import { SessionError, SessionService } from './session.service';

@Controller('session')
export class SessionController {
  constructor(private readonly sessionService: SessionService) {}

  /**
   * Creates a session. The optional `timeoutSeconds` sets the grace period a
   * disconnected participant has to reconnect (clamped to the configured max).
   */
  @Post('create')
  createSession(@Body() body?: { timeoutSeconds?: unknown }): {
    sessionId: string;
    timeoutSeconds: number;
  } {
    let timeoutMs: number;
    try {
      timeoutMs = this.sessionService.resolveTimeoutMs(body?.timeoutSeconds);
    } catch (error) {
      if (error instanceof SessionError)
        throw new BadRequestException(error.message);
      throw error;
    }
    const sessionId = this.sessionService.createSession(timeoutMs);
    return { sessionId, timeoutSeconds: timeoutMs / 1000 };
  }
}
