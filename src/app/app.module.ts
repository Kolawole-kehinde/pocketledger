import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { envSchema } from '../config/env.schema.js';
import { DatabaseModule } from '../infrastructure/database/database.module.js';
import { KafkaModule } from '../infrastructure/messaging/kafka/kafka.module.js';
import { OutboxModule } from '../infrastructure/messaging/outbox/outbox.module.js';
import { AuthModule } from '../modules/auth/auth.module.js';
import { FinancialHoldModule } from '../modules/financial-hold/financial-hold.module.js';
import { SecurityEventsModule } from '../modules/security-events/security-events.module.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: (config) => envSchema.parse(config),
    }),
    DatabaseModule,
    KafkaModule,
    OutboxModule,
    AuthModule,
    FinancialHoldModule,
    SecurityEventsModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
