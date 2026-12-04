import { Module } from '@nestjs/common';
import { SessionController } from './session.controller';
import { SessionService } from './session.service';
import { SessionGateway } from './session.gateway';
import { loadSessionConfig, SESSION_CONFIG } from './session.config';

@Module({
  controllers: [SessionController],
  providers: [
    { provide: SESSION_CONFIG, useFactory: () => loadSessionConfig() },
    SessionService,
    SessionGateway,
  ],
  exports: [SessionService],
})
export class SessionModule {}
