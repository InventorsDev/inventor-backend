import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
} from '@nestjs/common';
import { ApiBody } from '@nestjs/swagger';
import { UserInviteDto } from 'src/users/dto/user-invite.dto';
import {
  type AcceptLeadInvitationResponse,
  type DeclineLeadInvitationResponse,
  type InviteVerifyTokenResponse,
  LeadInvitationService,
} from '../services/lead-invitation.service';

@Controller('lead-invitations')
export class LeadInvitationController {
  constructor(private readonly leadInviteService: LeadInvitationService) {}

  @Get(':token')
  async verifyToken(
    @Param('token') token: string,
  ): Promise<InviteVerifyTokenResponse> {
    const isValid: InviteVerifyTokenResponse =
      await this.leadInviteService.verifyToken(token);
    if (!isValid.valid) throw new BadRequestException('Invalid token');
    return isValid;
  }

  @Post(':token/accept')
  @ApiBody({ type: UserInviteDto })
  acceptInvitation(
    @Param('token') token: string,
    @Body() body: UserInviteDto,
  ): Promise<AcceptLeadInvitationResponse> {
    return this.leadInviteService.acceptInvitation(token, body);
  }

  @Post(':token/decline')
  declineInvitation(
    @Param('token') token: string,
  ): Promise<DeclineLeadInvitationResponse> {
    return this.leadInviteService.declineInvitation(token);
  }
}
